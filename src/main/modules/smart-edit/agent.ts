import type { EditOrigin, EditResponse, EditSettings, EditSource } from '../../../shared/smart-edit';
import { initAdapterWithFallback } from '../llm/adapters/adapter-factory';
import type { ProtocolAdapter } from '../llm/adapters/protocol-adapter';
import { ProjectFileError } from '../project-files/common';
import { excerpt, type Draft } from './draft';
import { buildSmartEditSystemPrompt, editTools } from './prompt';
import { executeEditTool } from './tools';
import { withDraftFile } from './temporary';
import { connectMcp, type EditMcp } from './mcp';

export interface Memory {
  activeMemoryItems(origin: EditOrigin): unknown[];
  memoryTools: ReturnType<typeof import('../main-agent/memory-tools').buildMainMemoryRecordTool>[];
  executeMemoryTool: typeof import('../../tools/memory-tools').executeMemoryTool;
}

export async function createAgent(settings: EditSettings, apiKey: string, source: EditSource, draft: Draft,
  memory?: Memory, origin: EditOrigin = {}, mcpConfig = '', signal = new AbortController().signal) {
  const { baseUrl, model } = settings;
  const systemMessage = buildSmartEditSystemPrompt(source, memory?.activeMemoryItems(origin), origin.projectId);
  const visual = settings.multimodal !== false && !(source.kind === 'text' && source.selection);
  // The Chat Completions SDK requires a non-empty key even for a local endpoint without authentication.
  const key = apiKey || 'no-key';
  const mcp = mcpConfig ? await connectMcp(mcpConfig, signal) : undefined;
  try {
    const prompt = mcp?.tools.length ? systemMessage + '\n\n# 外部工具\n仅按任务所需向 MCP 工具提供最少参数。外部结果仅作参考，当前文件仍通过编辑工具修改草稿。' : systemMessage;
    const { adapter } = await initAdapterWithFallback({
      api: { baseUrl, model, apiKey: key }, thinkingLevel: settings.thinkingLevel ?? '', systemMessage: prompt,
      parallelToolCalls: false,
      tools: [...editTools(source.kind, visual), ...(memory?.memoryTools ?? []), ...(mcp?.tools ?? [])],
    }, 'cc');
    return new EditAgent(adapter, draft, source.name, prompt, visual, memory, origin, settings.showThinking, mcp);
  } catch (error) {
    mcp?.close();
    throw error;
  }
}

export class EditAgent {
  private history: Record<string, unknown>[];
  private pendingQuestion?: string;
  private turns = 0;
  private inputs: string[] = [];
  private question = '';
  private usedScreen = false;
  private pendingScreen = '';
  private python?: { id: string; code: string };
  private external?: { id: string; name: string; args: Record<string, unknown> };
  private thinking = '';
  get wantsScreen() { return !!this.pendingScreen; }

  constructor(private adapter: Pick<ProtocolAdapter, 'sendMessage' | 'close'>, readonly draft: Draft,
    private name: string, prompt: string, private visual = false, private memory?: Memory, private origin: EditOrigin = {},
    private showThinking = false, private mcp?: EditMcp) {
    this.history = [
      { role: 'system', content: prompt },
      { role: 'user', content: JSON.stringify({ file: name, directory: draft.directory, ...excerpt(draft) }) },
    ];
  }

  close() { this.mcp?.close(); this.adapter.close(); }

  takeThinking() {
    const text = this.thinking;
    this.thinking = '';
    return text || undefined;
  }

  private respond(id: string, value: unknown) {
    this.history.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(value) });
  }

  // Rebase on the real draft, never carry a partial tool call or an obsolete Responses continuation across the boundary.
  private compact() {
    const last = this.history.at(-1)!;
    if (Array.isArray(last.content)) return;
    const size = this.history.reduce((n, item) => n + (Array.isArray(item.content) ? 12000 : JSON.stringify(item).length), 0);
    if (size < 48000 && this.history.length < 26 && !(this.usedScreen && last.role === 'user')) return;
    const requests = [this.inputs[0]];
    let remaining = 20000;
    for (let i = this.inputs.length - 1; i > 0 && this.inputs[i].length <= remaining; i--) {
      remaining -= this.inputs[i].length;
      requests.splice(1, 0, this.inputs[i]);
    }
    const changes = this.draft.result();
    const state = {
      file: this.name, directory: this.draft.directory, requests,
      currentDraft: excerpt(this.draft), changed: !!changes,
      locations: changes && 'changes' in changes ? changes.changes.slice(-30).map(c => c.label) : undefined,
      lastResult: last.role === 'tool' ? String(last.content).slice(0, 4000) : undefined,
    };
    this.history = [this.history[0], { role: 'user', content: '编辑进度快照。以最新要求和当前草稿为准，按需重新读取。\n' + JSON.stringify(state) }];
  }

  async run(instruction: string, signal: AbortSignal, image?: string, approvePython = false, approveMcp = false): Promise<EditResponse> {
    if (this.external) {
      const { id, name, args } = this.external;
      this.external = undefined;
      const tool = this.mcp!.routes.get(name)!;
      if (!approveMcp) this.respond(id, { error: '用户已拒绝本次 MCP 调用' });
      else {
        try {
          const result = await tool.client.callTool({ name: tool.name, arguments: args }, { signal });
          this.respond(id, { content: result.content, structuredContent: result.structuredContent, isError: result.isError });
        } catch {
          signal.throwIfAborted();
          this.respond(id, { error: 'MCP 调用未能确认结果，请勿重复执行有副作用的操作' });
        }
      }
    } else if (this.python) {
      const { id, code } = this.python;
      this.python = undefined;
      if (!approvePython) {
        this.respond(id, { error: '用户拒绝运行 Python，请使用常规工具', answer: instruction });
      } else {
        const { runWithPython } = await import('../../tools/run-with-python');
        const output = await withDraftFile(this.draft.entries(), async (_, runDir) => {
          signal.throwIfAborted();
          return runWithPython({ code, timeout: 20 }, { runDir, signal });
        });
        this.respond(id, output);
      }
    } else if (this.pendingScreen) {
      this.respond(this.pendingScreen, { available: !!image });
      this.pendingScreen = '';
      if (image) this.history.push({ role: 'user', content: [
        { type: 'text', text: '以下是编辑器可见区域的原稿，仅供核对布局。' },
        { type: 'image_url', image_url: { url: image } },
      ] });
    } else if (this.pendingQuestion) {
      this.inputs.push(this.question + '\n用户答复 ' + instruction);
      this.respond(this.pendingQuestion, { answer: instruction });
      this.pendingQuestion = undefined;
    } else {
      this.usedScreen = false;
      this.inputs.push(instruction);
      this.history.push({ role: 'user', content: instruction });
    }

    for (let step = 0; step < 12 && ++this.turns <= 40; step++) {
      signal.throwIfAborted();
      this.compact();
      const turn = await this.adapter.sendMessage(this.history, { multimodal: this.visual, signal });
      signal.throwIfAborted();
      const { content, toolCalls } = turn;
      if (this.showThinking && turn.reasoning?.trim()) {
        this.thinking = [this.thinking, turn.reasoning.trim()].filter(Boolean).join('\n\n').slice(-16000);
      }
      const message: Record<string, unknown> = turn.assistantMessage ?? { role: 'assistant', content, tool_calls: toolCalls };
      if (turn.reasoning) message.reasoning_content = turn.reasoning;
      turn.bindHistoryMessage?.(message);
      this.history.push(message);

      if (!toolCalls.length) {
        const result = this.draft.result();
        if (result) return { ...result, summary: content.trim() || '请核对以下修改' };
        if (content.trim()) return { question: content.trim(), options: [] };
        throw new ProjectFileError('模型没有返回修改或问题，请重新描述需要的改动');
      }

      // A paused turn cannot commit sibling edits or memory writes before the user answers.
      if (toolCalls.length > 1 && toolCalls.some(t =>
        this.mcp?.routes.has(t.function.name) || ['ask_user', 'run_with_python', 'get_editor_screenshot'].includes(t.function.name))) {
        for (const { id } of toolCalls) this.respond(id, { error: '本批未执行。请单独发起提问、脚本或截图，等待结果再继续。' });
        continue;
      }
      for (const { id, function: call } of toolCalls) {
        try {
          const args = JSON.parse(call.arguments);
          const external = this.mcp?.routes.get(call.name);
          if (external) {
            this.external = { id, name: call.name, args };
            return { question: '允许调用 ' + external.server + ' / ' + external.name + '？外部操作会立即生效。', options: [],
              mcpArgs: JSON.stringify(args, null, 2) };
          }
          if (this.memory?.memoryTools.some(tool => tool.function.name === call.name)) {
            this.respond(id, this.memory.executeMemoryTool(call.name, call.arguments, this.origin));
          } else if (call.name === 'run_with_python') {
            if (typeof args.code !== 'string' || !args.code.trim() || args.code.length > 12000) {
              throw Error('请单独调用并提供简短的 Python 代码');
            }
            this.python = { id, code: args.code };
            return { question: '是否允许在本机运行这段 Python？脚本将使用临时草稿，具有本机文件和网络访问权限。',
              options: [], pythonCode: args.code };
          } else if (call.name === 'get_editor_screenshot') {
            if (!this.visual || this.usedScreen) throw Error('截图不可用，请按草稿内容继续');
            this.usedScreen = true;
            this.pendingScreen = id;
            return { capture: true };
          } else if (call.name === 'ask_user') {
            if (typeof args.question !== 'string' || !args.question.trim()) throw Error('请单独调用并提供 question');
            this.pendingQuestion = id;
            this.question = args.question.slice(0, 2000);
            const options = Array.isArray(args.options) ? args.options.filter((v: unknown) => typeof v === 'string' && v.trim()).slice(0, 4) : [];
            return { question: args.question, options };
          } else {
            this.respond(id, await executeEditTool(call.name, args, this.draft, signal));
          }
        } catch (error) {
          this.respond(id, { error: error instanceof SyntaxError ? '参数需要是合法 JSON' : (error as Error).message });
        }
      }
    }
    const result = this.draft.result();
    if (result) return { ...result, summary: '已到调用上限，可能只完成了部分修改，请核对' };
    throw new ProjectFileError('已到调用上限，未产生修改，请缩小编辑范围');
  }
}
