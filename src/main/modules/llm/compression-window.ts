import type { AdapterFinished } from './adapters/protocol-adapter';
import { IMAGE_PIXEL_SIZE } from './constants';

type Message = {
  role?: unknown;
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: unknown;
  tool_call_id?: unknown;
};

const chinese = /[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u;

/** 仅遍历正文、思考和工具调用，工具结果已包含在正文中。 */
function visitText(messages: readonly Message[], start: number, visit: (text: string) => void) {
  const count = (value: unknown) => { if (typeof value === 'string') visit(value); };
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    if (Array.isArray(message.content)) {
      for (const part of message.content) if (part.type === 'text') count(part.text);
    } else {
      count(message.content);
    }
    if (message.role !== 'assistant') continue;
    count(message.reasoning_content);
    if (!Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (call.type !== 'function') continue;
      count(call.function.name);
      count(call.function.arguments);
    }
  }
}

/** 执行记录只需字符数，不做语言分类或 token 估算。 */
export function countMessageChars(messages: readonly Message[], start = 0) {
  let chars = 0;
  visitText(messages, start, text => {
    for (const _ of text) chars++;
  });
  return chars;
}

export function measureMessages(messages: readonly Message[], start = 0, previous?: { zh: number; other: number }) {
  let zh = previous?.zh ?? 0;
  let other = previous?.other ?? 0;
  visitText(messages, start, text => {
    for (const char of text) {
      if (chinese.test(char)) zh++;
      else other++;
    }
  });
  return { zh, other, chars: zh + other, tokens: zh / 1.8 + other / 4 };
}

/** 按本地模型实测估算视觉分块。只计算用量，不改变原图或点击坐标。 */
function estimateImageTokens(size?: { width: number; height: number }) {
  if (!size) return 512;
  const { width, height } = size;
  const pixels = width * height;
  const effectivePixels = Math.min(1_600_000, Math.max(540 ** 2, pixels));
  const scale = Math.sqrt(effectivePixels / pixels);
  const columns = Math.ceil(width * scale / 42);
  const rows = Math.ceil(height * scale / 42);
  return (columns + 1) * rows + 2;
}

function estimateTokens(messages: readonly Message[]) {
  let { tokens } = measureMessages(messages);
  for (const { content } of messages) {
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === 'image_url') tokens += estimateImageTokens(part[IMAGE_PIXEL_SIZE]);
    }
  }
  return tokens;
}

/** 本轮用量已含图片、缓存与思考。仅在没有可用用量时估算输入和输出。 */
function turnTokens(usage: AdapterFinished['usage'], request: readonly Message[], response?: Message) {
  const { totalTokens, inputTokens, outputTokens } = usage ?? {};
  if (totalTokens != null && Number.isSafeInteger(totalTokens) && totalTokens > 0) return totalTokens;
  const input = inputTokens != null && Number.isSafeInteger(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const output = outputTokens != null && Number.isSafeInteger(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  if (input || output) return input + output;
  return estimateTokens(request) + (response ? estimateTokens([response]) : 0);
}

/** 收流结束时判定一次，预留 1/8 给生成。工具执行期间不再改判。 */
export function createCompressionTrigger(threshold: number | null, messages: readonly Message[]) {
  let pending = false;
  return {
    recordTurn(usage?: AdapterFinished['usage'], request = messages, response?: Message) {
      pending = threshold !== null && turnTokens(usage, request, response) >= threshold * 7 / 8;
    },
    get pending() { return pending; },
    reset() { pending = false; },
  };
}

/** 执行智能体按消息数取前 80%，向前调整到工具批次完整且保留区仍有正文的位置。 */
export function compressionCount(messages: readonly Message[]): number {
  const target = Math.floor(messages.length * 0.8);
  const pending = new Set<string>();
  let boundary = 0;
  let end = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !pending.delete(message.tool_call_id)) return 0;
    } else {
      if (pending.size) return 0;
      if (message.role === 'assistant') {
        const content = message.content;
        if (typeof content === 'string' ? content.trim() :
          Array.isArray(content) && content.some(part => part.type === 'text' && part.text?.trim())) {
          end = boundary;
        }
        for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          if (!call.id || pending.has(call.id)) return 0;
          pending.add(call.id);
        }
      }
    }
    if (!pending.size && i + 1 <= target) boundary = i + 1;
  }
  return pending.size ? 0 : end;
}
