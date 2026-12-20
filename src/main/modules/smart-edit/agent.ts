import type { EditMcp } from './mcp';
import type { AssistantUpdate, EditSettings, EditSource, EditorProject } from '../../../shared/smart-edit';
import { projectDirectory } from '../../../shared/project-ssh';
import { initAdapterWithFallback } from '../llm/adapters/adapter-factory';
import { compressMessagesToContextWithInstruction, countStringChars } from '../main-agent/context-compression';
import { buildSmartEditSystemPrompt } from './prompt';
import { assistantTools, executeAssistantTool } from './tools';

export type History = Record<string, unknown>[];
type Question = {
  mcp?: EditMcp; source: EditSource; question: string; image?: string; project: EditorProject;
  history: History; active: unknown[]; signal: AbortSignal;
  emit: (update: AssistantUpdate) => void; preparePython: () => Promise<void>;
};

function describeFile(source: EditSource, project: EditorProject) {
  const text = source.text || '';
  const excerpt = text.length > 24000 ? text.slice(0, 18000) + '\n…（中间已省略）…\n' + text.slice(-6000) : text;
  return JSON.stringify({ directory: projectDirectory(project), environment: project.kind, file: source.path,
    ...(excerpt && { [source.selection ? 'selection' : 'editor']: excerpt }) });
}

export async function askAssistant(settings: EditSettings, apiKey: string, input: Question): Promise<History> {
  const { signal, project, source, image, question, emit } = input;
  const { baseUrl, model, multimodal, showThinking, thinkingLevel } = settings;
  const api = { baseUrl, model, apiKey: apiKey || 'no-key' };
  const systemMessage = buildSmartEditSystemPrompt(source, input.active, project.projectId);
  const { adapter } = await initAdapterWithFallback({
    api, systemMessage, thinkingLevel, tools: [...assistantTools(project), ...(input.mcp?.tools ?? [])], parallelToolCalls: true,
    hooks: { onStreamRetry: () => emit({ type: 'retry' }) },
  }, 'cc');
  try {
    adapter.onChunk(({ type, delta }) => {
      if (delta && (type === 'content' || showThinking)) emit({ type, delta });
    });
    const text = describeFile(source, project) + '\n' + question;
    const user = { role: 'user', content: image
      ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: image } }] : text };
    // 仅提交完整问答。中止时不留下缺少 tool 返回值的会话记录。
    const messages: History = [{ role: 'system', content: systemMessage }, ...input.history, user];
    let size = countStringChars(input.history) + text.length;
    while (true) {
      signal.throwIfAborted();
      if (size > 48000) {
        const index = messages.indexOf(user);
        // 保留本次提问和最近的完整批次，不能拆开 tool_calls 与其返回值。
        const last = messages.findLastIndex(message => message.role === 'assistant');
        const history = messages.slice(1, index);
        if (last > index) history.push(...messages.slice(index + 1, last));
        if (history.length) {
          const summary = await compressMessagesToContextWithInstruction(
            history as unknown as Parameters<typeof compressMessagesToContextWithInstruction>[0], api, false,
            '简要保留文件路径、用户问题、已核实的事实和待确认事项。', signal);
          if (summary.trim()) {
            const tail = last > index ? messages.slice(last) : [];
            messages.splice(1, messages.length - 1, { role: 'user', content: summary }, user, ...tail);
            size = summary.length + text.length + countStringChars(tail);
          }
        }
      }
      const turn = await adapter.sendMessage(messages, { multimodal, signal });
      signal.throwIfAborted();
      const { content, reasoning, finished, toolCalls } = turn;
      if (finished.status !== 'completed') throw new Error(finished.error?.message ??
        (finished.incompleteReason === 'content_filter' ? '模型服务拦截了这次回答' : '回答未完成，请缩小问题范围后重试'));
      messages.push(turn.assistantMessage ?? { role: 'assistant', content: content || null,
        ...(toolCalls.length && { tool_calls: toolCalls }), ...(reasoning && { reasoning_content: reasoning }) });
      emit({ type: 'turn', content, thinking: showThinking ? reasoning : undefined,
        calls: toolCalls.map(call => ({ id: call.id, ...call.function })) });
      if (!toolCalls.length) {
        user.content = text;
        return messages.slice(1);
      }
      const results = await Promise.all(toolCalls.map(async ({ id, function: call }) => {
        let result;
        try {
          result = await executeAssistantTool(call.name, call.arguments, id, project, signal, input.preparePython, input.mcp);
        } catch (error) {
          result = { success: false, message: error instanceof Error ? error.message : '工具执行失败' };
        }
        signal.throwIfAborted();
        const content = JSON.stringify(result);
        emit({ type: 'result', id, success: result.success, result: content });
        return { role: 'tool', tool_call_id: id, content };
      }));
      messages.push(...results);
      size += countStringChars(results) + countStringChars(turn.assistantMessage);
    }
  } finally { adapter.close(); }
}
