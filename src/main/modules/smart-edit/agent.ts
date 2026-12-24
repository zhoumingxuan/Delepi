import { randomUUID } from 'node:crypto';
import type { AssistantEvent, AssistantQuestion, AssistantUpdate, EditRequest, EditSettings } from '../../../shared/smart-edit';
import { ComputerUse, type DesktopHost } from '../../tools/computer-use/computer-use';
import { supportsDesktopInput } from '../../tools/computer-use/desktop-input';
import { formatCurrentDateTime } from '../../utils/helper';
import { initAdapterWithFallback } from '../llm/adapters/adapter-factory';
import type { ProtocolAdapter } from '../llm/adapters/protocol-adapter';
import { connectMcp, type EditMcp } from './mcp';
import { buildSmartEditSystemPrompt } from './prompt';
import { createAssistantContext, type AssistantHistory } from './context-compression';
import { createAssistantTools } from './tools';

type Question = Extract<EditRequest, { action: 'ask' }>;
export type AssistantActions = {
  desktopHost?: () => Promise<DesktopHost | undefined>;
  activeMemoryItems: () => unknown[];
  preparePython: () => Promise<void>;
  send: (event: AssistantEvent) => void;
};

export class SmartEditAssistant {
  private mcp?: EditMcp;
  private controller?: AbortController;
  private pending?: { requestId: string; questionId: string; resolve: (answer: string) => void };
  private history: AssistantHistory = { background: '', messages: [] };

  constructor(private readonly actions: AssistantActions) {}

  newConversation() {
    if (!this.controller) this.history = { background: '', messages: [] };
  }

  answer({ requestId, questionId, answer }: Extract<EditRequest, { action: 'answer' }>) {
    const pending = this.pending;
    if (!pending || pending.requestId !== requestId || pending.questionId !== questionId) {
      throw Error('问题已失效。');
    }
    if (typeof answer !== 'string' || !answer.trim()) throw Error('请选择或填写答案。');
    pending.resolve(answer);
  }

  private askUser(requestId: string, signal: AbortSignal, emit: (update: AssistantUpdate) => void,
    prompt: Omit<AssistantQuestion, 'questionId'>) {
    signal.throwIfAborted();
    const questionId = randomUUID();
    return new Promise<string>((resolve, reject) => {
      const clear = () => {
        signal.removeEventListener('abort', cancel);
        this.pending = undefined;
      };
      const cancel = () => { clear(); reject(signal.reason); };
      this.pending = { requestId, questionId,
        resolve: answer => { clear(); resolve(answer); } };
      signal.addEventListener('abort', cancel, { once: true });
      try { emit({ type: 'question', questionId, ...prompt }); }
      catch (error) { clear(); reject(error); }
    });
  }

  stop(reason?: string) {
    this.controller?.abort(reason);
    this.controller = undefined;
    this.mcp?.close();
    this.mcp = undefined;
  }

  destroy() {
    this.stop();
    this.history = { background: '', messages: [] };
  }

  async askAssistant(settings: EditSettings, apiKey: string, request: Question, readMcpConfig: () => string) {
    if (this.controller) throw new Error('请等待当前回答完成。');
    const askedAt = formatCurrentDateTime();
    const { requestId, question } = request;
    const { baseUrl, model, multimodal, showThinking, thinkingLevel } = settings;
    const { actions } = this;
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    const emit = (update: AssistantUpdate) => {
      if (!signal.aborted) actions.send({ requestId, update });
    };
    const computer = multimodal && supportsDesktopInput()
      ? new ComputerUse(signal, reason => this.stop(reason), shortcut => emit({ type: 'computer', shortcut }), actions.desktopHost) : undefined;
    let adapter: ProtocolAdapter | undefined;
    try {
      if (settings.hasMcp && !this.mcp) {
        const mcp = await connectMcp(readMcpConfig(), signal);
        signal.throwIfAborted();
        this.mcp = mcp;
      }
      const systemMessage = buildSmartEditSystemPrompt(actions.activeMemoryItems(), !!computer);
      const api = { baseUrl, model, apiKey: apiKey || 'no-key' };
      const { tools, execute } = createAssistantTools({
        signal, computer, mcp: this.mcp, preparePython: actions.preparePython,
        visionModelConfig: multimodal ? api : undefined,
        askUser: prompt => this.askUser(requestId, signal, emit, prompt),
      });
      const setup = await initAdapterWithFallback({
        api,
        systemMessage, thinkingLevel, tools, parallelToolCalls: true,
        hooks: { onStreamRetry: () => emit({ type: 'retry' }) },
      }, 'cc');
      adapter = setup.adapter;
      adapter.onChunk(({ type, delta }) => {
        if (delta && (type === 'content' || showThinking)) emit({ type, delta });
      });

      const user = { role: 'user', content: `## 用户最新输入内容
- 时间：${askedAt}
- 内容：
${question}` };
      const context = createAssistantContext(this.history, systemMessage, user, api, signal,
        status => emit({ type: 'compression', status }));
      const { messages } = context;
      let requestMessages: typeof messages | undefined;
      while (true) {
        signal.throwIfAborted();
        if (!requestMessages) {
          await context.step();
          signal.throwIfAborted();
          const observation = computer?.takeObservation();
          requestMessages = observation ? [...messages, observation] : messages;
        }
        const turn = await adapter.sendMessage(requestMessages, { multimodal, signal, includeUsage: true });
        signal.throwIfAborted();
        const { content, reasoning, finished, toolCalls } = turn;
        // 整批参数可解析后才写入历史、发送输入。解析失败沿用本轮请求和截图。
        let args: unknown[];
        try {
          args = toolCalls.map(call => JSON.parse(call.function.arguments));
        } catch {
          computer?.cancelHeldInput();
          emit({ type: 'discardMessage' });
          continue;
        }
        requestMessages = undefined;
        if (finished.status !== 'completed') throw new Error(finished.error?.message ??
          (finished.incompleteReason === 'content_filter' ? '模型服务拦截了这次回答' : '回答未完成，请缩小问题范围后重试'));
        messages.push(turn.assistantMessage ?? { role: 'assistant', content: content || null,
          ...(toolCalls.length && { tool_calls: toolCalls }), ...(reasoning && { reasoning_content: reasoning }) });
        context.recordTurn(finished.usage);
        emit({ type: 'turn', content, thinking: showThinking ? reasoning : undefined,
          calls: toolCalls.map(call => ({ id: call.id, ...call.function })) });
        if (!toolCalls.length) {
          if (!content.trim()) continue;
          // 只提交完成的问答，停止或出错时不改写上一次对话。
          this.history = context.history();
          return;
        }
        const firstQuestion = toolCalls.find(call => call.function.name === 'ask_user');
        if (firstQuestion) computer?.pause();
        let desktopFailed = false;
        const run = async (item: typeof toolCalls[number], input: unknown) => {
          const { id, function: call } = item;
          let result;
          try {
            if (call.name === 'ask_user' && item !== firstQuestion) throw Error('每次只确认一件事。请根据用户的答复判断是否需要追问。');
            if (call.name.startsWith('computer_')) {
              if (firstQuestion) throw Error('请先等待用户答复，再操作电脑。');
              if (desktopFailed) throw Error('上一步桌面操作失败，请重新查看界面。');
            }
            result = await execute(call.name, input, id);
          } catch (error) {
            if (call.name.startsWith('computer_')) {
              desktopFailed = true;
              computer?.cancelHeldInput();
            }
            result = { success: false, message: error instanceof Error ? error.message : '工具执行失败' };
          }
          signal.throwIfAborted();
          const content = JSON.stringify(result);
          emit({ type: 'result', id, success: result.success, result: content });
          return { role: 'tool' as const, tool_call_id: id, content };
        };
        // 同一桌面的操作按模型给出的顺序执行，其余工具保持并行。
        let desktop: Promise<unknown> = Promise.resolve();
        const results = await Promise.all(toolCalls.map((call, index) => {
          if (!call.function.name.startsWith('computer_')) return run(call, args[index]);
          const job = desktop.then(() => run(call, args[index]));
          desktop = job;
          return job;
        }));
        messages.push(...results);
      }
    } catch (error) {
      if (signal.aborted) throw Error(typeof signal.reason === 'string' ? signal.reason : '已停止回答');
      throw error;
    } finally {
      computer?.close();
      adapter?.close();
      if (this.controller === controller) this.controller = undefined;
    }
  }
}
