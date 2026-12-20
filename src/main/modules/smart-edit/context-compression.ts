import type { CompressionStatus } from '../../../shared/smart-edit';
import type { NonStreamChatOptions, ModelConfig } from '../llm/openai-client';
import { nonStreamChatNoRetry } from '../llm/openai-client';
import { countStringChars } from '../llm/message-size';
import { formatCurrentDateTime } from '../../utils/helper';
import { compressionPrompt } from './compression-prompt';

type Message = Record<string, unknown>;
export type AssistantHistory = { background: string; messages: Message[] };
const threshold = 256 * 1024;

// 背景只放在本次用户消息的首个文本块。保留原消息，下一次提问时不重复携带背景。
function withBackground(user: Message, background: string) {
  if (!background) return user;
  const content = Array.isArray(user.content) ? user.content : [{ type: 'text', text: user.content }];
  return { ...user, content: [{ type: 'text', text: background }, ...content] };
}

export function createAssistantContext(history: AssistantHistory, systemMessage: string, user: Message,
  modelConfig: ModelConfig, signal: AbortSignal, notify: (status: CompressionStatus) => void) {
  const system = { role: 'system', content: systemMessage };
  let { background } = history;
  let previous = history.messages;
  const messages: Message[] = [system, ...previous, withBackground(user, background)];
  // 系统提示和本次提问原样保留。历史问答及本轮已完成的工具调用计入增量。
  let chars = countStringChars(previous);
  let counted = messages.length;
  let failed = false;

  async function step() {
    for (; counted < messages.length; counted++) chars += countStringChars(messages[counted]);
    if (chars <= threshold || signal.aborted) return;
    if (!failed) notify('in-progress');
    try {
      // 首次发送前只整理旧对话，避免把新的文件内容和截图也交给摘要请求。
      const snapshot = messages.length === previous.length + 2
        ? [system, withBackground(previous[0], background), ...previous.slice(1)]
        : messages;
      const result = await nonStreamChatNoRetry({
        modelConfig, signal,
        messages: [...snapshot, { role: 'user', content: compressionPrompt }] as NonStreamChatOptions['messages'],
        thinking: modelConfig.model.toLowerCase().startsWith('glm')
          ? { enableThinking: true, reasoningEffort: 'low' } : undefined,
      });
      signal.throwIfAborted();
      const summary = result.content.trim();
      if (!summary || result.toolCalls?.length || result.finishReason === 'length' || result.finishReason === 'content_filter') {
        throw Error('摘要不完整');
      }
      background = ['# 背景信息', '压缩时间：' + formatCurrentDateTime(), summary.replace(/\r\n?/g, '\n').replace(/^/gm, '> ')].join('\n');
      messages.splice(1, messages.length - 1, withBackground(user, background));
      previous = [];
      counted = messages.length;
      chars = 0;
      failed = false;
      notify('completed');
    } catch (error) {
      if (signal.aborted) throw error;
      if (!failed) notify('failed');
      failed = true;
    }
  }

  return {
    messages, step,
    history(): AssistantHistory {
      return { background, messages: [...previous, user, ...messages.slice(previous.length + 2)] };
    },
  };
}
