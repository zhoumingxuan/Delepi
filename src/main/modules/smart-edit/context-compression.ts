import type { CompressionStatus } from '../../../shared/smart-edit';
import type { NonStreamChatOptions, ModelConfig } from '../llm/openai-client';
import { nonStreamChatNoRetry } from '../llm/openai-client';
import { createCompressionTrigger } from '../llm/compression-window';
import { formatCurrentDateTime } from '../../utils/helper';
import { compressionPrompt } from './compression-prompt';

type Message = Record<string, unknown> & { role?: string };
export type AssistantHistory = { background: string; messages: Message[] };
const threshold = 256 * 1024;

function latestInput(user: Message): Message {
  const label = '【当前用户最新输入】';
  const content = Array.isArray(user.content)
    ? [{ type: 'text', text: label }, ...user.content]
    : `${label}\n${String(user.content).replace(/^## 用户最新输入内容\r?\n/, '')}`;
  return { ...user, content };
}

export function createAssistantContext(history: AssistantHistory, systemMessage: string, user: Message,
  modelConfig: ModelConfig, signal: AbortSignal, notify: (status: CompressionStatus) => void) {
  const system = (block: string) => ({ role: 'system', content: block ? `${systemMessage}\n\n${block}` : systemMessage });
  let { background } = history;
  const messages: Message[] = [system(background), ...history.messages, user];
  const trigger = createCompressionTrigger(threshold, messages);
  let compressed = false;

  async function step() {
    if (!trigger.pending) return;
    try {
      signal.throwIfAborted();
      notify('in-progress');
      const result = await nonStreamChatNoRetry({
        modelConfig, signal,
        messages: [...messages, { role: 'user' as const, content: compressionPrompt }] as NonStreamChatOptions['messages'],
        thinking: modelConfig.model.toLowerCase().startsWith('glm')
          ? { enableThinking: true, reasoningEffort: 'low' } : undefined,
      });
      signal.throwIfAborted();
      const summary = result.content.trim();
      if (!summary || result.toolCalls?.length || (result.finishReason && result.finishReason !== 'stop')) {
        throw Error('摘要不完整');
      }
      const nextBackground = `# 背景信息
\`\`\`
最近一次更新时间：${formatCurrentDateTime()}
内容：
${summary}
\`\`\``;
      // 从原系统提示词重新构造，旧背景只参加压缩，不在新请求中叠加。
      messages.splice(0, messages.length, system(nextBackground), latestInput(user));
      background = nextBackground;
      compressed = true;
    } catch (error) {
      if (signal.aborted) throw error;
      notify('failed');
      return;
    } finally {
      trigger.reset();
    }
    notify('completed');
  }

  return {
    messages, step, recordTurn: trigger.recordTurn,
    history(tail: Message[] = []): AssistantHistory {
      if (!compressed) return { background, messages: [...messages.slice(1), ...tail] };
      // 最新输入标记仅供本轮续写。终答已汇入背景时，不随下一问重放旧提问。
      const rest = [...messages.slice(2), ...tail];
      return { background, messages: rest.length ? [user, ...rest] : [] };
    },
  };
}
