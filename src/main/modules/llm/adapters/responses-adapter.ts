/**
 * ResponsesAdapter - Responses API 端点适配器
 *
 * 任务内用原始 output 回放，宿主消息只用于定位已采纳的轮次和提供新增输入。
 * 支持服务端续接时只发送新增部分。旧会话缺少原始输出时才转换宿主消息。
 *
 * 终结判定双锚定：
 *  1. 权威锚 = 终结事件全集（response.completed / response.failed / response.incomplete /
 *     独立 error 事件——承载 incomplete_details/usage/error 载荷，不可替代）；
 *  2. 冗余帧锚 = data:[DONE]（所有终结路径流末恒发；到达即停止 SSE 读取）；
 *  3. 严禁依赖连接关闭（EOF）——服务器 [DONE] 后不关闭连接（12s socket 超时）；
 *  4. 流耗尽无终结事件兜底 → onFinished{failed, 'protocol-error: stream exhausted...'}；
 *  5. HTTP 200 不作轮次成败判据（失败轮 HTTP 仍 200、首个事件即 response.failed）。
 *
 * SSE 事件分发 + 信号映射：
 *  - 权威锚 = reasoning item 的 output_item.done（恒到达；reasoning_text.done 仅纠偏不触发）；
 *  - 同刻同源 = message item 的 output_item.done → 单回调 end:'message'；
 *  - onToolCall 铁律 = 仅 function_call item 的 output_item.done（完整快照）触发，
 *    绝不以 added/delta 中间态触发；
 *  - 纯工具轮无 message item → 缺席（不对称论证）。
 *
 * 自有重试器：不依赖 runModelApiWithRetry 的 CC 错误形态判定；重试节律对齐
 * 工程惯例（1s）；重试边界调用
 * init.hooks.onStreamRetry（复位协议等价承载——end 信号态随思考
 * 增量态一并复位）；上限 5 次，耗尽抛 ModelApiAbortError（宿主 catch 分类链兼容）。
 *
 * 有状态模式：previous_response_id + store=true；内部恒 stateful=true 起步
 * （宿主侧不外放接线，判断全部 adapter 内自适应）；instructions 每轮重传
 * （官方明文不随 previous_response_id 继承）；首轮响应回显验证——response.completed 的
 * response 对象 store===true 才关联 response.id 续接，store===false/字段缺失判端点不支持
 * → 本实例内禁用 stateful 后续全量重传（防增量静默丢历史）；服务端指明 id 失效 → 自动回退
 * 无状态完整回传并告警；store/previous_response_id 参数被拒（extra_forbidden/unrecognized
 * 类指纹）→ 仅 stateful 语境永久禁用降级（防重发死循环）。
 */

import {
  ProtocolAdapter,
  type AdapterChunk,
  type AdapterFinished,
  type AdapterInitResult,
  type AdapterToolCall,
  type AdapterToolMessage,
  type AdapterTurnResult,
  type AdapterThinkingLevel,
} from './protocol-adapter';
import { ModelApiAbortError, MODEL_API_RETRY_LIMIT, sleepBeforeRetry } from '../model-retry';

/** 自有重试器节律（1s，对齐现状工程惯例）；重试上限共用 model-retry.ts 导出的 MODEL_API_RETRY_LIMIT（同值 5） */
const RESPONSES_RETRY_DELAY_MS = 1_000;
/** 客户端超时：沿用现状 600s 风格起步（openai-client.ts L149） */
const RESPONSES_REQUEST_TIMEOUT_MS = 600_000;

/** 可重试错误码（智谱字符串错误码分类表） */
const RETRYABLE_ERROR_CODES = new Set([
  'rate_limit_exceeded',
  'slow_down',
  'server_error',
  'server_is_overloaded',
]);

/** HTTP 状态级可重试（SSE 未建立时的传输层分类） */
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);

type ResponsesInputItem = Record<string, unknown>;

interface ResponseHistory {
  output: ResponsesInputItem[];
  responseId?: string;
}

/** 流式事件宽松载荷 */
type LooseEvent = {
  type?: string;
  item?: Record<string, unknown> | null;
  delta?: string;
  text?: string;
  response?: Record<string, unknown> | null;
  code?: string;
  message?: string;
  output_index?: number;
  content_index?: number;
};

export class ResponsesAdapter extends ProtocolAdapter {
  private chunkHandler: ((chunk: AdapterChunk) => void) | null = null;
  private toolCallHandler: ((toolCall: AdapterToolCall) => AdapterToolMessage | undefined) | null = null;
  private finishedHandler: ((finished: AdapterFinished) => void) | null = null;

  /** 有状态模式（内部恒 true 起步——宿主不再传 stateful；端点不支持经首轮 store 回显验证自动禁用） */
  private stateful = false;
  // 只关联本次适配器内实际采纳的消息。被拒绝重生成的回复、压缩移除的历史均不会参与续接。
  private history = new WeakMap<object, ResponseHistory>();

  /** 兼容明确拒绝 reasoning 输入的端点。只在发送时过滤，保留原始快照。 */
  private reasoningItemReturnDisabled = false;

  /** must-be-passed-back 复位重发实例级限次 guard：
   *  reasoning 剥离态后续工具轮命中 DeepSeek『The `reasoning_text` in the thinking mode
   *  must be passed back to the API』400 时，复位剥离标志恢复 reasoning 回传并重发一次；
   *  guard 置位后本实例不再二次复位重发（第二次命中按原错误失败上抛，防与 vllm 指纹
   *  形成置位→剥离→复位→再发震荡）。 */
  private reasoningMustPassBackResetDone = false;

  /** 只读暴露：历史驻留模式（'server'=stateful 服务端续接 / 'client'=stateless 全量重传）。
   *  供宿主判断更换历史前缀后是否需要断开旧响应的续接。
   *  只读不改写：不构成 stateful 内聚整改所禁止的"宿主侧 stateful 接线"（写/配置通道——
   *  init 不接收 stateful 扩展键的既定边界不变，见上方 init 注释）；getter 不参与任何请求体构造。
   *  本类私有扩展成员，不进入基类七成员契约（protocol-adapter.ts 七成员：init/close/sendMessage/
   *  insertMessage/onChunk/onToolCall/onFinished）。未来实现服务端驻留的新适配器应实现同名 getter。 */
  public get historyResidency(): 'client' | 'server' {
    return this.stateful ? 'server' : 'client';
  }

  /** 压缩成功后从新背景续写。保留原始输出，下一次响应仍可正常续接。 */
  resetContinuation(retained: readonly object[]): void {
    for (const message of retained) {
      const entry = this.history.get(message);
      if (entry) entry.responseId = undefined;
    }
  }

  constructor() {
    super();
  }

  /** init 扩展（非静默偏离）：stateful 内聚——init 不再
   *  接收 stateful 扩展键（类型交集同步收敛），内部恒以 stateful=true 起步，端点是否真支持
    *  经首轮 store 回显验证自动判定（不支持自动禁用）；成败化契约：基类校验/
   *  快照成功后 POST 探查 {baseUrl}/responses——HTTP 404 = 协议不存在 = 初始化失败（智谱
   *  Coding 端点预期 404 → 降级链换 CC）；任何其他 HTTP 状态 = 协议存在 = 探查通过；
   *  网络层失败/超时 = 探查未通过。 */
  async init(config: Parameters<ProtocolAdapter['init']>[0]): Promise<AdapterInitResult> {
    const baseResult = await super.init(config);
    if (!baseResult.success) {
      return baseResult;
    }
    this.stateful = true;
    this.reasoningItemReturnDisabled = false;
    this.reasoningMustPassBackResetDone = false;
    return this.probeProtocolEndpoint('/responses');
  }

  onChunk(handler: (chunk: AdapterChunk) => void): void {
    if (typeof handler !== 'function') {
      throw new Error('onChunk 注册失败：handler 非 function');
    }
    this.chunkHandler = handler;
  }

  onToolCall(handler: (toolCall: AdapterToolCall) => AdapterToolMessage | undefined): void {
    if (typeof handler !== 'function') {
      throw new Error('onToolCall 注册失败：handler 非 function');
    }
    this.toolCallHandler = handler;
  }

  onFinished(handler: (finished: AdapterFinished) => void): void {
    if (typeof handler !== 'function') {
      throw new Error('onFinished 注册失败：handler 非 function');
    }
    this.finishedHandler = handler;
  }

  // ============================================================
  // sendMessage：翻译 → 请求 → SSE 分发 → 双锚定终结
  // ============================================================

  async sendMessage(
    messages: Array<Record<string, unknown>>,
    opts: { multimodal: boolean; signal?: AbortSignal },
  ): Promise<AdapterTurnResult> {
    this.assertUsable('sendMessage');
    this.terminal = false;

    // 排水：构建协议请求体之前、同步（无 await）排空 insert 队列（硬约束）
    this.drainPendingMessages(messages);

    let attempt = 0;
    while (true) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason ?? new Error('ABORTED');
      }

      // 每次按当前续接状态组包。续接失败后，同一批工具结果随完整历史重发，无需再次执行工具。
      const body = this.buildRequest(messages, opts.multimodal);
      let outcome: ResponsesTurnOutcome;
      try {
        outcome = await this.executeStreamRequest(body, opts.signal);
      } catch (error) {
        if (opts.signal?.aborted
          || (error instanceof DOMException && error.name === 'AbortError')
          || (error instanceof Error && error.message === 'ABORTED')) {
          throw error; // 中止即异常路径：不触发 onFinished，原样上抛
        }
        if (this.tryFallback(body, error)) continue;
        const classified = classifyError(error);
        if (classified.retryable) {
          if (attempt >= MODEL_API_RETRY_LIMIT) {
            const abortError = new ModelApiAbortError({
              cause: error,
              retryCount: attempt,
              message: `Responses 端点错误已重试 ${MODEL_API_RETRY_LIMIT} 次，按取消处理：${errorMessage(error)}`,
            });
            this.fireFinished({ status: 'failed', error: { message: abortError.message }, finishReason: null });
            throw abortError;
          }
          attempt += 1;
          // 重试边界：复位协议回调（end 信号态随思考增量态一并复位）
          this.hooksRef?.onStreamRetry?.();
          await sleepBeforeRetry(RESPONSES_RETRY_DELAY_MS, opts.signal);
          continue;
        }
        // 不可重试失败：失败轮恒触发 onFinished 后原样上抛
        const message = errorMessage(error);
        const code = errorCode(error);
        this.fireFinished({
          status: 'failed',
          error: { ...(code ? { code } : {}), message },
          finishReason: null,
        });
        throw error;
      }

      // ---- 流内失败分类（SSE 终结事件 failed/error：HTTP 200 不作判据） ----
      if (outcome.kind === 'failed') {
        const code = outcome.error?.code ?? '';
        const message = `[responses] ${code ? code + ': ' : ''}${outcome.error?.message ?? 'response.failed'}`;
        if (this.tryFallback(body, message)) {
          this.hooksRef?.onStreamRetry?.();
          continue;
        }
        if (RETRYABLE_ERROR_CODES.has(code)) {
          if (attempt >= MODEL_API_RETRY_LIMIT) {
            const abortError = new ModelApiAbortError({
              cause: new Error(outcome.error?.message ?? 'response.failed'),
              retryCount: attempt,
              message: `Responses 端点错误已重试 ${MODEL_API_RETRY_LIMIT} 次，按取消处理：${outcome.error?.message ?? ''}`,
            });
            this.fireFinished({ status: 'failed', error: { message: abortError.message }, finishReason: null });
            throw abortError;
          }
          attempt += 1;
          this.hooksRef?.onStreamRetry?.();
          await sleepBeforeRetry(RESPONSES_RETRY_DELAY_MS, opts.signal);
          continue;
        }
        // 不可重试：onFinished(failed) + reject（宿主 catch 分类链处理）
        this.fireFinished({
          status: 'failed',
          error: { ...(code ? { code } : {}), message: outcome.error?.message ?? 'response.failed' },
          finishReason: null,
        });
        throw new Error(message);
      }

      // ---- 成功/截断终结 ----
      const finished = this.buildFinished(outcome);
      this.fireFinished(finished);
      if (this.stateful && (!outcome.responseId || outcome.storeEcho !== true || outcome.kind !== 'completed')) {
        this.stateful = false;
      }
      return this.buildTurnResult(outcome, finished);
    }
  }

  // ============================================================
  // 原生输出回放与服务端续接
  // ============================================================

  private buildRequest(
    messages: Array<Record<string, unknown>>,
    multimodal: boolean,
  ): Record<string, unknown> {
    const input: ResponsesInputItem[] = [];
    const body: Record<string, unknown> = { model: this.apiConfig!.model, stream: true, input };
    const system = this.systemMessage || messages.find(m => m.role === 'system')?.content;
    if (typeof system === 'string' && system) body.instructions = system;
    const reasoning = buildReasoningParam(this.resolveThinkingLevel());
    if (reasoning) body.reasoning = reasoning;
    const tools = this.translateTools(this.resolveTools());
    if (tools) body.tools = tools;

    let start = 0;
    if (this.stateful) {
      body.store = true;
      // 父响应已包含当轮全部输出。以已采纳的助手消息为界，只发送其后的工具结果和新提示。
      // 中间回复后没有新增输入时回放完整历史，避免向父响应发送空 input。
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role !== 'assistant') continue;
        const previousId = this.history.get(messages[i])?.responseId;
        if (previousId && i + 1 < messages.length) {
          body.previous_response_id = previousId;
          start = i + 1;
        }
        break;
      }
    }

    for (let i = start; i < messages.length; i++) {
      const message = messages[i];
      if (message.role === 'user') {
        input.push(...translateUserMessage(message, multimodal));
      } else if (message.role === 'assistant') {
        const output = this.history.get(message)?.output;
        // 保持原始 output 顺序，所有调用在前，随后才是宿主追加的各个结果。
        for (const item of output?.length ? output : translateLegacyAssistant(message)) {
          if (this.reasoningItemReturnDisabled && item.type === 'reasoning') continue;
          input.push(item);
        }
      } else if (message.role === 'tool') {
        input.push(translateToolMessage(message));
      }
    }
    return body;
  }

  /** HTTP 和流内错误共用降级逻辑。仅改变下一次组包方式，不改动原始输出。 */
  private tryFallback(body: Record<string, unknown>, error: unknown): boolean {
    if (this.stateful && ((body.previous_response_id && isPreviousResponseIdInvalidError(error))
      || isStatefulParameterRejectedError(error))) {
      this.stateful = false;
      console.warn('[responses-adapter] 服务端续接不可用，改用完整历史重发');
      return true;
    }
    if (!this.reasoningItemReturnDisabled && isReasoningItemRejectedError(error)) {
      this.reasoningItemReturnDisabled = true;
      console.warn('[responses-adapter] 端点拒绝 reasoning item，去除后重发');
      return true;
    }
    if (this.reasoningItemReturnDisabled && !this.reasoningMustPassBackResetDone
      && isReasoningMustBePassedBackError(error)) {
      this.reasoningItemReturnDisabled = false;
      this.reasoningMustPassBackResetDone = true;
      console.warn('[responses-adapter] 端点要求回传 reasoning item，恢复原始内容后重发');
      return true;
    }
    return false;
  }

  /** 工具定义转换：OpenAI Chat 嵌套形态 → Responses 扁平形态 */
  private translateTools(
    tools: Array<Record<string, unknown>> | undefined,
  ): Array<Record<string, unknown>> | undefined {
    if (!tools || !tools.length) {
      return undefined;
    }
    const out: Array<Record<string, unknown>> = [];
    for (const tool of tools) {
      const fn = (tool as { function?: Record<string, unknown> }).function;
      if (!fn || typeof fn !== 'object') {
        continue; // 白名单：非 function 形态不透传
      }
      const flat: Record<string, unknown> = { type: 'function' };
      if (typeof fn.name === 'string') flat.name = fn.name;
      if (typeof fn.description === 'string') flat.description = fn.description;
      if (fn.parameters && typeof fn.parameters === 'object') flat.parameters = fn.parameters;
      out.push(flat);
    }
    return out.length ? out : undefined;
  }

  // ============================================================
  // HTTP + SSE 读取与事件分发（双锚定）
  // ============================================================

  private async executeStreamRequest(
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<ResponsesTurnOutcome> {
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), RESPONSES_REQUEST_TIMEOUT_MS);
    const onUserAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeoutTimer);
        throw signal.reason ?? new Error('ABORTED');
      }
      signal.addEventListener('abort', onUserAbort, { once: true });
    }
    let res: Response;
    try {
      res = await fetch(`${trimBaseUrl(this.apiConfig!.baseUrl)}/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiConfig!.apiKey}`,
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
// 传输层错误归一化为带 name/code 的 Error 交分类器
      if (signal?.aborted) {
        throw signal.reason ?? new Error('ABORTED');
      }
      throw normalizeTransportError(error);
    } finally {
      // fetch 已 settle：超时计时器仅在流读取期间保留
    }

    // HTTP 非 200：进入错误分类（HTTP 200 不作成功判据——仅放行读取 SSE）
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener('abort', onUserAbort);
      let code = '';
      let message = errBody.slice(0, 500) || `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(errBody) as { error?: { code?: string; message?: string } };
        if (parsed?.error) {
          code = typeof parsed.error.code === 'string' ? parsed.error.code : '';
          if (typeof parsed.error.message === 'string') message = parsed.error.message;
        }
      } catch {
        // 非 JSON 错误体：保留原文片段
      }
      const error = new Error(`[responses] ${code ? code + ': ' : ''}${message}`) as Error & { code?: string; status?: number };
      error.code = code || String(res.status);
      error.status = res.status;
      throw error;
    }

    // ---- SSE 增量重组读取（chunked 分帧正确重组：按行缓冲，绝不分帧即解析） ----
    const state = new ResponsesStreamState();
    const reader = res.body?.getReader();
    if (!reader) {
      clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener('abort', onUserAbort);
      throw new Error('[responses] 响应无 body（流不可读）');
    }
    try {
      const decoder = new TextDecoder();
      let buffer = '';
      let stopped = false;
      const processLine = (rawLine: string): void => {
        if (stopped) return;
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') {
          // SSE 事件边界（空行）：分发收集到的 event/data
          const shouldStop = state.dispatchEvent(this);
          if (shouldStop) stopped = true;
          return;
        }
        if (line.startsWith('event:')) {
          state.currentEvent = line.slice(6).trim();
          return;
        }
        if (line.startsWith('data:')) {
          state.currentData += (state.currentData ? '\n' : '') + line.slice(5).trimStart();
          return;
        }
        // 注释行/未知行：安全忽略
      };
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break; // 流耗尽（reader 自然结束）
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx >= 0) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          processLine(line);
          if (stopped) break;
          newlineIdx = buffer.indexOf('\n');
        }
      }
// 流耗尽兜底：无终结事件 → protocol-error（禁 EOF 判定——到达此点
      // 意味着连接关闭而未收到终结事件/[DONE]，属协议完整性违例）
      if (!state.terminalFired) {
        state.finishAsExhausted();
      }
      return state.buildOutcome();
    } finally {
      // 停止读取：释放底层连接（服务端 [DONE] 后不关闭连接——不主动取消将挂住至超时）
      clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener('abort', onUserAbort);
      try {
        await reader.cancel();
      } catch {
        // 已取消/已结束：忽略
      }
    }
  }

  // ---- 分发层经 state 回调宿主（由 ResponsesStreamState.dispatchEvent 调用） ----

  /** onChunk 发出（回调内异常吞掉记日志不中断生成流） */
  emitChunk(chunk: AdapterChunk): void {
    if (this.closed || !this.chunkHandler) return;
    try {
      this.chunkHandler(chunk);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[responses-adapter] onChunk 回调异常（已吞掉）:', err);
    }
  }

  /** onToolCall 发出（仅 function_call item output_item.done 完整快照） */
  emitToolCall(toolCall: AdapterToolCall): void {
    if (this.closed || !this.toolCallHandler) return;
    try {
      this.toolCallHandler(toolCall);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[responses-adapter] onToolCall 回调异常（按该工具执行失败处理）:', err);
    }
  }

  private fireFinished(finished: AdapterFinished): void {
    if (this.closed || !this.finishedHandler) return;
    try {
      this.finishedHandler(finished);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[responses-adapter] onFinished 回调异常（已吞掉）:', err);
    }
  }

  private buildFinished(outcome: ResponsesTurnOutcome): AdapterFinished {
    if (outcome.kind === 'completed') {
      return {
        status: 'completed',
        ...(outcome.usage ? { usage: outcome.usage } : {}),
        ...(outcome.model ? { model: outcome.model } : {}),
        assistantMessage: outcome.assistantMessage,
        finishReason: outcome.toolCalls.length > 0 ? 'tool_calls' : 'stop',
      };
    }
    if (outcome.kind === 'incomplete') {
      return {
        status: 'incomplete',
        incompleteReason: outcome.incompleteReason,
        ...(outcome.usage ? { usage: outcome.usage } : {}),
        ...(outcome.model ? { model: outcome.model } : {}),
        assistantMessage: outcome.assistantMessage,
        finishReason: outcome.incompleteReason === 'max_output_tokens' ? 'length' : null,
      };
    }
    return {
      status: 'failed',
      error: { message: outcome.error?.message ?? 'failed' },
      finishReason: null,
    };
  }

  private buildTurnResult(outcome: ResponsesTurnOutcome, finished: AdapterFinished): AdapterTurnResult {
    const history: ResponseHistory = {
      output: outcome.output ?? [],
      responseId: this.stateful ? outcome.responseId : undefined,
    };
    const bindHistoryMessage = (message: object) => {
      this.history.set(message, history);
    };
    // 直接使用返回消息的调用方及重新构建展示消息的调用方共享同一份原始输出。
    if (outcome.assistantMessage) bindHistoryMessage(outcome.assistantMessage);
    return {
      bindHistoryMessage,
      content: outcome.content,
      reasoning: outcome.reasoning,
      toolCalls: outcome.toolCalls,
      finished,
      assistantMessage: outcome.assistantMessage,
      finishReason: finished.finishReason ?? null,
      model: outcome.model,
    };
  }

  protected releaseResources(): void {
    this.history = new WeakMap();
    this.chunkHandler = null;
    this.toolCallHandler = null;
    this.finishedHandler = null;
  }
}

// ============================================================
// SSE 分发状态机（独立类：单轮隔离，事件序严格对齐实测形态）
// ============================================================

class ResponsesStreamState {
  currentEvent = '';
  currentData = '';
  terminalFired = false;

  /** 流内累积 */
  private reasoningAcc = '';
  private contentAcc = '';
  private toolCalls: AdapterToolCall[] = [];
  // 部分兼容端点只在 output_item.done 提供完整 item，按 output_index 保留原序。
  private readonly doneItems = new Map<number, ResponsesInputItem>();
  private s1OpenReasoning = false;

  private outcome: ResponsesTurnOutcome | null = null;

  /** 分发单个 SSE 事件（event+data 已收集完整）；返回 true = 停止读取 */
  dispatchEvent(adapter: ResponsesAdapter): boolean {
    const eventType = this.currentEvent || inferEventTypeFromData(this.currentData);
    const dataRaw = this.currentData;
    this.currentEvent = '';
    this.currentData = '';

    // [DONE] 流帧终结冗余确认（不承载语义；到达即停止读取）
    if (dataRaw === '[DONE]') {
      return true;
    }

    let event: LooseEvent | null = null;
    if (dataRaw) {
      try {
        event = JSON.parse(dataRaw) as LooseEvent;
      } catch {
        // data 解析失败（chunked 切裂残留等）：event: 行为权威事件类型恢复源，
        // 无载荷可分发时安全跳过该事件（不中断流）
        return false;
      }
    }

    switch (eventType) {
      case 'response.created':
      case 'response.in_progress':
        return false; // 非终结，无信号
      default:
        break;
    }

    if (!event) {
      return false;
    }

    switch (eventType) {
// ---- reasoning item 生命周期 ----
      case 'response.output_item.added': {
        const item = event.item ?? {};
        const itemType = typeof item.type === 'string' ? item.type : '';
        if (itemType === 'reasoning') {
          // 开启 reasoning 累积窗口（不回调）
          this.s1OpenReasoning = true;
        }
        return false;
      }
      case 'response.content_part.added':
        return false; // part 结构事件仅实现细节，不产出信号
      case 'response.reasoning_text.delta': {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (delta) {
          this.reasoningAcc += delta;
          adapter.emitChunk({ type: 'reasoning', delta, cumulative: this.reasoningAcc });
        }
        return false;
      }
      case 'response.reasoning_summary_text.delta': {
        // OpenAI 端点预留（智谱无）：归入 reasoning，与 reasoning_text 并存时按到达顺序拼接
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (delta) {
          this.reasoningAcc += delta;
          adapter.emitChunk({ type: 'reasoning', delta, cumulative: this.reasoningAcc });
        }
        return false;
      }
      case 'response.reasoning_text.done':
      case 'response.reasoning_summary_text.done': {
        // cumulative 校验纠偏（done 携带该段完整 text），不推送
        if (typeof event.text === 'string' && event.text) {
          this.reasoningAcc = event.text;
        }
        return false;
      }
      case 'response.output_item.done': {
        const item = event.item ?? {};
        const itemType = typeof item.type === 'string' ? item.type : '';
        if (itemType) this.doneItems.set(event.output_index ?? this.doneItems.size, item);
        if (itemType === 'reasoning') {
// 权威锚点：reasoning item 的 output_item.done（恒先于后继 item added）
          if (this.s1OpenReasoning) {
            adapter.emitChunk({
              type: 'reasoning',
              delta: '',
              cumulative: this.reasoningAcc,
              end: 'segment',
            });
            this.s1OpenReasoning = false;
          }
          return false;
        }
        if (itemType === 'message') {
// 同刻同源：message item done → 单回调 end:'message'（重合合一；
          //   空 message item 亦发一次——每条实际存在的 message 恰一次）
          adapter.emitChunk({
            type: 'content',
            delta: '',
            cumulative: this.contentAcc,
            end: 'message',
          });
          return false;
        }
        if (itemType === 'function_call') {
// onToolCall 触发铁律：仅 output_item.done 完整快照（绝不以 added/delta 中间态触发）
          const callId = typeof item.call_id === 'string' ? item.call_id : '';
          const name = typeof (item as { name?: unknown }).name === 'string'
            ? (item as { name: string }).name : '';
          const args = typeof (item as { arguments?: unknown }).arguments === 'string'
            ? (item as { arguments: string }).arguments : '';
          if (callId && name) {
            const toolCall: AdapterToolCall = {
              id: callId, // call_id ↔ 宿主 id 恒等直传
              type: 'function',
              function: { name, arguments: args },
            };
            this.toolCalls.push(toolCall);
            adapter.emitToolCall(toolCall);
          }
          return false;
        }
        return false; // 未知 item 类型：安全忽略（白名单）
      }
// ---- message item 增量（response.output_text.delta/.done） ----
      case 'response.output_text.delta': {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (delta) {
          this.contentAcc += delta;
          adapter.emitChunk({ type: 'content', delta, cumulative: this.contentAcc });
        }
        return false;
      }
      case 'response.output_text.done': {
        if (typeof event.text === 'string' && event.text) {
          this.contentAcc = event.text; // cumulative 校验纠偏，不推送
        }
        return false;
      }
      case 'response.content_part.done':
        return false;
// ---- function_call 增量（中间态零触发） ----
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done':
        return false; // 可选增量缓存：完整快照以 output_item.done 为准
      // ---- 终结事件全集（权威锚） ----
      case 'response.completed': {
        const response = event.response ?? {};
        const output = this.applyCompletedSnapshot(response);
        this.outcome = {
          kind: 'completed',
          output,
          content: this.contentAcc,
          reasoning: this.reasoningAcc,
          toolCalls: this.toolCalls,
          usage: extractUsage(response),
          model: typeof response.model === 'string' ? response.model : undefined,
          responseId: typeof response.id === 'string' ? response.id : undefined,
          storeEcho: typeof response.store === 'boolean' ? response.store : undefined,
          assistantMessage: buildAssistantMessage(this.contentAcc, this.toolCalls),
        };
        this.terminalFired = true;
        return true; // 终结事件到达即停止 SSE 消费（不等待 [DONE]/EOF）
      }
      case 'response.incomplete': {
        const response = event.response ?? {};
        const output = this.applyCompletedSnapshot(response);
        const reasonRaw = ((response.incomplete_details ?? {}) as { reason?: unknown }).reason;
        const reason = typeof reasonRaw === 'string' ? reasonRaw : undefined;
        this.outcome = {
          kind: 'incomplete',
          output,
          content: this.contentAcc,
          reasoning: this.reasoningAcc,
          toolCalls: this.toolCalls,
          incompleteReason: (reason === 'max_output_tokens' || reason === 'max_messages'
            || reason === 'content_filter' || reason === 'steered') ? reason : undefined,
          usage: extractUsage(response),
          model: typeof response.model === 'string' ? response.model : undefined,
          responseId: typeof response.id === 'string' ? response.id : undefined,
          assistantMessage: buildAssistantMessage(this.contentAcc, this.toolCalls),
        };
        this.terminalFired = true;
        return true;
      }
      case 'response.failed': {
        const response = event.response ?? {};
        const error = (response.error ?? {}) as { code?: unknown; message?: unknown };
        this.outcome = {
          kind: 'failed',
          content: this.contentAcc,
          reasoning: this.reasoningAcc,
          toolCalls: this.toolCalls,
          error: {
            ...(typeof error.code === 'string' ? { code: error.code } : {}),
            message: typeof error.message === 'string' ? error.message : 'response.failed',
          },
          usage: undefined,
          model: undefined,
          responseId: typeof response.id === 'string' ? response.id : undefined,
          assistantMessage: undefined,
        };
        this.terminalFired = true;
        return true;
      }
      case 'error': {
// 独立 error 事件（type 字面 error）：分发层独立处理（不依赖 response.failed 先行）
        this.outcome = {
          kind: 'failed',
          content: this.contentAcc,
          reasoning: this.reasoningAcc,
          toolCalls: this.toolCalls,
          error: {
            ...(typeof event.code === 'string' ? { code: event.code } : {}),
            message: typeof event.message === 'string' ? event.message : 'error event',
          },
          usage: undefined,
          model: undefined,
          responseId: undefined,
          assistantMessage: undefined,
        };
        this.terminalFired = true;
        return true;
      }
      default:
        // 未知事件：安全忽略（智谱事件全集 19 种之外/no-op；白名单）
        return false;
    }
  }

  /** 宿主从同一份快照提取展示与执行字段，回放保留原始摘要、密文、批注和扩展字段。 */
  private applyCompletedSnapshot(response: Record<string, unknown>): ResponsesInputItem[] {
    const output: ResponsesInputItem[] = Array.isArray(response.output) && response.output.length
      ? response.output
      : [...this.doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
    let reasoning = '';
    let content = '';
    const toolCalls: AdapterToolCall[] = [];
    for (const item of output) {
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'reasoning') {
        reasoning += extractItemText(item);
      } else if (itemType === 'message') {
        content += extractItemText(item);
      } else if (itemType === 'function_call') {
        const callId = typeof item.call_id === 'string' ? item.call_id : '';
        const name = typeof item.name === 'string' ? item.name : '';
        const args = typeof item.arguments === 'string' ? item.arguments : '';
        if (callId && name) {
          toolCalls.push({ id: callId, type: 'function', function: { name, arguments: args } });
        }
      }
    }
    if (reasoning) this.reasoningAcc = reasoning;
    if (content) this.contentAcc = content;
    if (toolCalls.length) this.toolCalls = toolCalls;
    return output;
  }

/** 流耗尽兜底（无终结事件/[DONE] 而连接关闭——协议完整性守卫） */
  finishAsExhausted(): void {
    this.outcome = {
      kind: 'failed',
      content: this.contentAcc,
      reasoning: this.reasoningAcc,
      toolCalls: this.toolCalls,
      error: { message: 'protocol-error: stream exhausted without terminal event' },
      usage: undefined,
      model: undefined,
      responseId: undefined,
      assistantMessage: undefined,
    };
    this.terminalFired = true;
  }

  buildOutcome(): ResponsesTurnOutcome {
    if (!this.outcome) {
      this.finishAsExhausted();
    }
    return this.outcome!;
  }
}

// ============================================================
// 类型与纯函数
// ============================================================

type ResponsesTurnOutcome = {
  kind: 'completed' | 'incomplete' | 'failed';
  output?: ResponsesInputItem[];
  content: string;
  reasoning: string;
  toolCalls: AdapterToolCall[];
  incompleteReason?: 'max_output_tokens' | 'max_messages' | 'content_filter' | 'steered';
  error?: { code?: string; message: string };
  usage?: AdapterFinished['usage'];
  model?: string;
  responseId?: string;
  /** response.completed 回显的 response.store 布尔原样（字段缺失=undefined）——有状态回显验证探测点 */
  storeEcho?: boolean;
  assistantMessage?: Record<string, unknown>;
};

/** user 消息翻译（image_url→input_image 平铺剔除 detail；multimodal=false 含图 fail-fast） */
function translateUserMessage(
  message: Record<string, unknown>,
  multimodal: boolean,
): ResponsesInputItem[] {
  const content = message.content;
  if (typeof content === 'string') {
    return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] }];
  }
  if (!Array.isArray(content)) {
    // 现状不产生的形态：白名单跳过
    return [];
  }
  const parts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const record = part as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') {
      parts.push({ type: 'input_text', text: record.text });
      continue;
    }
    if (record.type === 'image_url') {
      if (!multimodal) {
// fail-fast：宿主侧非法输入优于服务端 400 报错
        throw new Error('[responses-adapter] multimodal=false 但消息含 image part（fail-fast 拒绝）');
      }
      const imageUrl = record.image_url as { url?: unknown } | undefined;
      if (imageUrl && typeof imageUrl.url === 'string') {
        // 平铺字符串，剔除 detail（智谱无此字段）
        parts.push({ type: 'input_image', image_url: imageUrl.url });
      }
      continue;
    }
    // 未知 part 类型：不透传（白名单）
  }
  return [{ type: 'message', role: 'user', content: parts }];
}

/** 旧会话没有原生 item 时只回传可还原的正文和调用。展示用思考文本无法还原原始 reasoning。 */
function translateLegacyAssistant(message: Record<string, unknown>): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [];
  if (typeof message.content === 'string' && message.content) {
    items.push({ type: 'message', role: 'assistant', content: message.content });
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const fn = call?.function;
      if (typeof call?.id !== 'string' || !call.id || typeof fn?.name !== 'string' || !fn.name) continue;
      items.push({
        type: 'function_call',
        name: fn.name,
        call_id: call.id,
        arguments: typeof fn.arguments === 'string' ? fn.arguments : '{}',
      });
    }
  }
  return items;
}

/** tool 消息翻译（output 仅字符串；非 string 防御性 JSON 序列化） */
function translateToolMessage(message: Record<string, unknown>): ResponsesInputItem {
  const callId = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
  const raw = message.content;
  const output = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
  return { type: 'function_call_output', call_id: callId, output };
}

/** reasoning effort 透传（服务端默认都开 thinking；不转换——vllm 有 xhigh 枚举）：
 *  空串→undefined 不发 reasoning 参数（服务端默认开 thinking——DeepSeek 官方与 vllm 双端点实测：
 *  不带 reasoning 参数时首个产出 item 均为 reasoning）；任何非空档位原样透传 {effort:level} 零收敛
 *  （vllm pydantic 白名单 {none,minimal,low,medium,high,xhigh,max} 原生含 xhigh/minimal
 *  ultra→400 literal_error 一手实测；DeepSeek 官方宽松放行任意字符串并按文档映射 xhigh→high/
 *  minimal→low）；未知字符串同样原样透传，枚举校验交由服务端（400 即既有错误分类路径）。 */
function buildReasoningParam(level: AdapterThinkingLevel): { effort: Exclude<AdapterThinkingLevel, ''> } | undefined {
  if (!level) {
    return undefined; // 空串→不发送 reasoning 参数（服务端默认开 thinking）
  }
  return { effort: level };
}

function extractUsage(response: Record<string, unknown>): AdapterFinished['usage'] {
  const usage = response.usage as Record<string, unknown> | null | undefined;
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }
  const out: NonNullable<AdapterFinished['usage']> = {};
  if (typeof usage.input_tokens === 'number') out.inputTokens = usage.input_tokens;
  if (typeof usage.output_tokens === 'number') out.outputTokens = usage.output_tokens;
  if (typeof usage.total_tokens === 'number') out.totalTokens = usage.total_tokens;
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  if (outputDetails && typeof outputDetails.reasoning_tokens === 'number') {
    out.reasoningTokens = outputDetails.reasoning_tokens;
  }
  const inputDetails = usage.input_tokens_details as Record<string, unknown> | undefined;
  if (inputDetails && typeof inputDetails.cached_tokens === 'number') {
    out.cachedTokens = inputDetails.cached_tokens;
  }
  return Object.keys(out).length ? out : undefined;
}

function extractItemText(item: Record<string, unknown>): string {
  const content = item.content;
  if (!Array.isArray(content)) {
    return '';
  }
  let text = '';
  for (const part of content) {
    if (part && typeof part === 'object') {
      const record = part as Record<string, unknown>;
      if (typeof record.text === 'string') {
        text += record.text;
      }
    }
  }
  return text;
}

/** 宿主统一格式 assistant 消息（形态对齐现状 streamChatOnce 产物 L388-404：
 *  hasToolCalls 时 content=null；reasoning_content 不含——executor 侧补挂逻辑等价保留） */
function buildAssistantMessage(
  content: string,
  toolCalls: AdapterToolCall[],
): Record<string, unknown> {
  const hasToolCalls = toolCalls.length > 0;
  return {
    role: 'assistant',
    content: hasToolCalls ? null : content,
    ...(hasToolCalls
      ? {
          tool_calls: toolCalls.map((toolCall) => ({
            id: toolCall.id,
            type: 'function',
            function: { name: toolCall.function.name, arguments: toolCall.function.arguments },
          })),
        }
      : {}),
    refusal: null,
  };
}

/** event: 行缺失时从 data 推断事件类型（实测形态兼容：智谱恒带 event: 行，此为防御） */
function inferEventTypeFromData(dataRaw: string): string {
  if (!dataRaw || dataRaw === '[DONE]') {
    return '';
  }
  try {
    const parsed = JSON.parse(dataRaw) as { type?: string };
    return typeof parsed.type === 'string' ? parsed.type : '';
  } catch {
    return '';
  }
}

function trimBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

/** 错误分类（未列枚举默认不可重试——保守策略） */
function classifyError(error: unknown): { retryable: boolean } {
  const code = errorCode(error);
  if (code && RETRYABLE_ERROR_CODES.has(code)) {
    return { retryable: true };
  }
  const status = error && typeof error === 'object' && 'status' in error
    ? (error as { status?: unknown }).status : undefined;
  if (typeof status === 'number' && RETRYABLE_HTTP_STATUS.has(status)) {
    return { retryable: true };
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'TypeError' || name === 'APIConnectionError' || name === 'APIConnectionTimeoutError') {
    // fetch 网络层失败（TypeError: fetch failed 等）：可重试（对齐现状网络错误 10s 档——
// 统一 1s 节律为保守收敛，对齐工程惯例）
    return { retryable: true };
  }
  return { retryable: false };
}

/** previous_response_id 失效检测（服务端错误指明：7 天有效期/不存在/store 未开启等）。
 *  'previous_response_not_found'（Sub2API code 形态，与 OpenAI 错误码同形——
 *  错误串 '[responses] previous_response_not_found: not found'，既有三子串全不命中）；既有三关键词保留 */
function isPreviousResponseIdInvalidError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes('previous_response_id')
    || message.includes('previous response')
    || message.includes('response not found')
    || message.includes('previous_response_not_found');
}

/** stateful 专属参数（store/previous_response_id）被端点拒绝的指纹：OpenAI 形态
 *  'Unrecognized request argument supplied: store' / 'Unknown parameter: ...' / 'unknown_argument'；
 *  pydantic/vllm 形态 'Extra inputs are not permitted'（code=extra_forbidden）。
 *  仅在 this.stateful 语境下检测（缩小误匹配面：非有状态请求的参数被拒走既有失败路径不降级）。 */
function isStatefulParameterRejectedError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes('extra_forbidden')
    || message.includes('extra inputs are not permitted')
    || message.includes('unrecognized request argument')
    || message.includes('unknown parameter')
    || message.includes('unknown_argument');
}

/** reasoning input item 被端点拒绝的 400 校验指纹（vllm 真实端点实测形态）：
 *  仅命中『端点期望 input_text 而实得 reasoning_text』的 item 类型校验错误——
 *  vllm/pydantic 形态（errBody.slice(0,500) 截断窗口内实测齐备）：
 *   loc 'body.input.N.EasyInputMessageParam.content.M.ResponseInputTextParam.type'
 *   + msg "Input should be 'input_text'" + input 'reasoning_text'；
 *   等价精确形态（expected …'input_text'… got …'reasoning_text'…）同收。
 *  互斥设计：DeepSeek 官方 thinking+tools 强校验 400『The `reasoning_text` in the thinking
 *  mode must be passed back to the API』含 reasoning_text 但绝不含 input_text——首门
 *  『双关键词齐备』即拒，绝不触发本降级（防占位机制被误伤）。 */
function isReasoningItemRejectedError(error: unknown): boolean {
  const lower = errorMessage(error).toLowerCase();
  if (!lower.includes('input_text') || !lower.includes('reasoning_text')) {
    return false; // 互斥首门：缺任一关键词（DeepSeek must-be-passed-back 形态无 input_text）即不命中
  }
  return lower.includes('responseinputtextparam.type')
    || lower.includes("input should be 'input_text'")
    || (/expected.{0,80}'input_text'/.test(lower) && /got.{0,80}'reasoning_text'/.test(lower));
}

/** DeepSeek 官方 thinking+tools 强校验指纹（must-be-passed-back，端点实测原文）：
 *  『The `reasoning_text` in the thinking mode must be passed back to the API
 *  (request_id: <UUID>)』/ type invalid_request_error / code invalid_request_error——
 *  含 reasoning_text + must be passed back 双关键词（全量重传/续接两种错误体逐字段同构）。
 *  与 vllm 三重门指纹（isReasoningItemRejectedError）天然互斥：vllm 形态必含 input_text
 *  （其互斥首门要求 input_text+reasoning_text 双关键词齐备），本指纹形态不含 input_text
 *  且 vllm 形态不含 must be passed back——两指纹无交集，识别互不误伤。 */
function isReasoningMustBePassedBackError(error: unknown): boolean {
  const lower = errorMessage(error).toLowerCase();
  return lower.includes('reasoning_text') && lower.includes('must be passed back');
}

function normalizeTransportError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(`[responses] 传输层错误：${String(error)}`);
}

