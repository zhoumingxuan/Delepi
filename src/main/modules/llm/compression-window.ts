/** 执行智能体与智能助手共用的压缩范围。调用方排除各自固定保留的消息。 */
type Message = {
  role?: unknown;
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: unknown;
  tool_call_id?: unknown;
};

const chinese = /[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u;

/** 按正文、思考和工具调用计量，工具返回值已在正文中。 */
export function measureMessages(messages: readonly Message[], start = 0, previous?: { zh: number; other: number }) {
  let zh = previous?.zh ?? 0;
  let other = previous?.other ?? 0;
  function count(text: unknown) {
    if (typeof text !== 'string') return;
    for (const char of text) {
      if (chinese.test(char)) zh++;
      else other++;
    }
  }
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
  return { zh, other, chars: zh + other, tokens: zh / 1.5 + other / 4 };
}

/** 从最早的消息起取前 80%，向下取整。工具调用与紧随的所有结果不可拆分。 */
export function compressionCount(messages: readonly Message[]): number {
  const target = Math.floor(messages.length * 0.8);
  const pending = new Set<string>();
  let end = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !pending.delete(message.tool_call_id)) return 0;
    } else {
      if (pending.size) return 0;
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (!call.id || pending.has(call.id)) return 0;
          pending.add(call.id);
        }
      }
    }
    // 只在整批结果收齐处切分。首批就超过目标时，取这一整批。
    if (!pending.size && (i + 1 <= target || !end)) end = i + 1;
  }
  return pending.size ? 0 : end;
}
