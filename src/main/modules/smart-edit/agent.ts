import { randomUUID } from 'node:crypto';
import type { AssistantEvent, AssistantQuestion, AssistantUpdate, EditRequest, EditSettings, EditorProject, EditorRect } from '../../../shared/smart-edit';
import { RunShellWithSsh } from '../../tools/run-shell-with-ssh';
import { formatCurrentDateTime } from '../../utils/helper';
import { buildDataUrl } from '../../utils/model-image';
import { initAdapterWithFallback } from '../llm/adapters/adapter-factory';
import type { ProtocolAdapter } from '../llm/adapters/protocol-adapter';
import { connectMcp, type EditMcp } from './mcp';
import { buildSmartEditSystemPrompt } from './prompt';
import { createAssistantContext, type AssistantHistory } from './context-compression';
import { createAssistantTools } from './tools';

type Question = Extract<EditRequest, { action: 'ask' }>;
export type AssistantActions = {
  capture: (rect: EditorRect) => Promise<Buffer | undefined>;
  activeMemoryItems: (project: EditorProject) => unknown[];
  preparePython: () => Promise<void>;
  send: (event: AssistantEvent) => void;
};

export class SmartEditAssistant {
  private readonly sshShell = new RunShellWithSsh();
  private mcp?: EditMcp;
  private controller?: AbortController;
  private pending?: { requestId: string; questionId: string; choices?: string[]; resolve: (answer: string) => void };
  private history: AssistantHistory = { background: '', messages: [] };

  constructor(readonly project: EditorProject, private readonly actions: AssistantActions) {}

  newConversation() {
    if (!this.controller) this.history = { background: '', messages: [] };
  }

  answer({ requestId, questionId, answer }: Extract<EditRequest, { action: 'answer' }>) {
    const pending = this.pending;
    if (!pending || pending.requestId !== requestId || pending.questionId !== questionId) {
      throw Error('问题已失效。');
    }
    if (typeof answer !== 'string' || !answer.trim()) throw Error('请选择或填写答案。');
    if (pending.choices && !pending.choices.includes(answer)) throw Error('请选择是否录入记忆。');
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
      this.pending = { requestId, questionId, choices: prompt.memories ? prompt.options : undefined,
        resolve: answer => { clear(); resolve(answer); } };
      signal.addEventListener('abort', cancel, { once: true });
      try { emit({ type: 'question', questionId, ...prompt }); }
      catch (error) { clear(); reject(error); }
    });
  }

  stop() {
    this.controller?.abort();
    this.controller = undefined;
    this.mcp?.close();
    this.mcp = undefined;
  }

  destroy() {
    this.sshShell.destroy();
    this.stop();
    this.history = { background: '', messages: [] };
  }

  async askAssistant(settings: EditSettings, apiKey: string, request: Question, readMcpConfig: () => string) {
    if (this.controller) throw new Error('请等待当前回答完成。');
    const askedAt = formatCurrentDateTime();
    const { requestId, source, question, rect } = request;
    const { baseUrl, model, multimodal, showThinking, thinkingLevel } = settings;
    const { project, actions, sshShell } = this;
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    const emit = (update: AssistantUpdate) => {
      if (!signal.aborted) actions.send({ requestId, update });
    };
    let adapter: ProtocolAdapter | undefined;
    try {
      const image = multimodal && rect && !source.selection ? await actions.capture(rect).catch(() => undefined) : undefined;
      signal.throwIfAborted();
      if (settings.hasMcp && !this.mcp) {
        const mcp = await connectMcp(readMcpConfig(), signal);
        signal.throwIfAborted();
        this.mcp = mcp;
      }
      const systemMessage = buildSmartEditSystemPrompt(project, actions.activeMemoryItems(project));
      const api = { baseUrl, model, apiKey: apiKey || 'no-key' };
      const { tools, execute } = createAssistantTools({
        project, signal, sshShell, mcp: this.mcp, preparePython: actions.preparePython,
        visionModelConfig: multimodal ? api : undefined,
        confirmMemory: settings.confirmMemory,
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

      const files = request.files.map(file => file.path === source.path ? {
        ...file, current: true,
        ...(source.text && { [source.selection ? 'selection' : 'editor']: source.text }),
      } : file);
      const text = `## 用户最新输入内容
      \`\`\`
      - 时间：\`${askedAt}\`
      - 内容：\`${question}\`
      \`\`\`

      ## 用户当前打开的文件列表(** 用户当前可见的文件 **)
      \`\`\`json
      ${JSON.stringify(files)}
      \`\`\`
      `;
      const user = { role: 'user', content: image
        ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: buildDataUrl(image, 'image/jpeg') } }]
        : text };
      const context = createAssistantContext(this.history, systemMessage, user, api, signal,
        status => emit({ type: 'compression', status }));
      const { messages } = context;
      while (true) {
        signal.throwIfAborted();
        await context.step();
        signal.throwIfAborted();
        const turn = await adapter.sendMessage(messages, { multimodal, signal, includeUsage: true });
        signal.throwIfAborted();
        const { content, reasoning, finished, toolCalls } = turn;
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
        const run = async (item: typeof toolCalls[number]) => {
          const { id, function: call } = item;
          let result;
          try {
            if (call.name === 'ask_user' && item !== firstQuestion) throw Error('每次只确认一件事。请根据用户的答复判断是否需要追问。');
            result = await execute(call.name, call.arguments, id);
          } catch (error) {
            result = { success: false, message: error instanceof Error ? error.message : '工具执行失败' };
          }
          signal.throwIfAborted();
          const content = JSON.stringify(result);
          emit({ type: 'result', id, success: result.success, result: content });
          return { role: 'tool' as const, tool_call_id: id, content };
        };
        // 每轮只发起一个普通提问。记忆确认按调用顺序逐次展示，其他工具仍并行执行。
        let dialog: Promise<unknown> | undefined;
        const results = await Promise.all(toolCalls.map(call => {
          const confirm = call.function.name === 'record_memories' && settings.confirmMemory !== false;
          if (call !== firstQuestion && !confirm) return run(call);
          const job = dialog ? dialog.then(() => run(call)) : run(call);
          dialog = job;
          return job;
        }));
        messages.push(...results);
      }
    } finally {
      adapter?.close();
      if (this.controller === controller) this.controller = undefined;
    }
  }
}
