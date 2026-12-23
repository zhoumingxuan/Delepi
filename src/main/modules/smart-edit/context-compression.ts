import type { CompressionStatus } from '../../../shared/smart-edit';
import type { NonStreamChatOptions, ModelConfig } from '../llm/openai-client';
import type { AdapterFinished } from '../llm/adapters/protocol-adapter';
import { nonStreamChatNoRetry } from '../llm/openai-client';
import { compressionCount, measureMessages } from '../llm/compression-window';
import { formatCurrentDateTime } from '../../utils/helper';
import { compressionPrompt } from './compression-prompt';

type Message = Record<string, unknown>;
export type AssistantHistory = { background: string; messages: Message[]; tokens?: number };
const threshold = 256 * 1024;
// 1024 × 768 截图在本地模型实测约 497 token。只在缺少用量时估算，不统计 Base64 字符。
const screenshotTokens = 512;

function estimate(messages: Message[], start = 0) {
  let tokens = measureMessages(messages, start).tokens;
  for (let i = start; i < messages.length; i++) {
    const content = messages[i].content;
    if (Array.isArray(content)) {
      for (const part of content) if (part.type === 'image_url') tokens += screenshotTokens;
    }
  }
  return tokens;
}

// 背景只在发送时注入首条 user。若旧问题已压缩而回答仍保留，背景单独承接这段回答。
function withBackground(messages: Message[], background: string): Message[] {
  if (!background) return messages;
  const block = { type: 'text', text: background };
  const first = messages[0];
  if (first.role !== 'user') return [{ role: 'user', content: [block] }, ...messages];
  const content = Array.isArray(first.content) ? first.content : [{ type: 'text', text: first.content }];
  return [{ ...first, content: [block, ...content] }, ...messages.slice(1)];
}

export function createAssistantContext(history: AssistantHistory, systemMessage: string, user: Message,
  modelConfig: ModelConfig, signal: AbortSignal, notify: (status: CompressionStatus) => void) {
  const system = { role: 'system', content: systemMessage };
  let { background } = history;
  let previous = history.messages;
  const prefix = () => [system, ...withBackground([...previous, user], background)];
  const messages: Message[] = prefix();
  // 历史问答和本轮已完成的消息参与计量。当前提问及其截图始终保留。
  let roundStart = messages.length;
  let tokens = history.tokens ?? estimate(previous);
  let counted = messages.length;
  let failed = false;

  // 在 assistant 入列、工具结果返回前更新。用量已覆盖整个请求和本轮输出，后续只计新增消息。
  function recordTurn(usage: AdapterFinished['usage']) {
    const total = usage?.totalTokens;
    const combined = (usage?.inputTokens ?? NaN) + (usage?.outputTokens ?? NaN);
    const reported = total && total > 0 ? total : combined;
    if (Number.isSafeInteger(reported) && reported > 0) {
      tokens = reported;
    } else {
      if (counted === roundStart) tokens += estimate([user]);
      tokens += estimate(messages, counted);
    }
    counted = messages.length;
  }

  async function step() {
    if (signal.aborted) return;
    tokens += estimate(messages, counted);
    counted = messages.length;
    if (tokens < threshold) return;
    const increment = previous.concat(messages.slice(roundStart));
    const count = compressionCount(increment);
    if (!count) return;
    if (!failed) notify('in-progress');
    try {
      const snapshot = increment.slice(0, count);
      // 仅当摘要涉及本轮的工具或回答时，才需要当前提问作为上下文。
      const fromRound = Math.max(0, count - previous.length);
      if (fromRound) snapshot.splice(previous.length, 0, user);
      const result = await nonStreamChatNoRetry({
        modelConfig, signal,
        messages: [system, ...withBackground(snapshot, background), { role: 'user', content: compressionPrompt }] as NonStreamChatOptions['messages'],
        thinking: modelConfig.model.toLowerCase().startsWith('glm')
          ? { enableThinking: true, reasoningEffort: 'low' } : undefined,
      });
      signal.throwIfAborted();
      const summary = result.content.trim();
      if (!summary || result.toolCalls?.length || result.finishReason === 'length' || result.finishReason === 'content_filter') {
        throw Error('摘要不完整');
      }
      background = `
# 背景信息（** 触发【上下文压缩指令】会引发更新 **）
\`\`\`
最近一次更新时间：${formatCurrentDateTime()}
内容(实际背景信息内容）：
${summary}
\`\`\`
`;
      previous = previous.slice(count);
      const next = prefix();
      messages.splice(0, roundStart + fromRound, ...next);
      roundStart = next.length;
      counted = messages.length;
      // 压缩后原请求的 usage 已失效，只按保留的消息重新计量。
      tokens = estimate(increment, count);
      if (counted > roundStart) tokens += estimate([user]);
      failed = false;
      notify('completed');
    } catch (error) {
      if (signal.aborted) throw error;
      if (!failed) notify('failed');
      failed = true;
    }
  }

  return {
    messages, step, recordTurn,
    history(): AssistantHistory {
      return { background, messages: [...previous, user, ...messages.slice(roundStart)], tokens };
    },
  };
}
