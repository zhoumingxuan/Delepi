/**
 * 执行子智能体的固定前缀为 system 和首条 user（原任务书 + 背景信息 + 当前任务日志）。
 * 只有增量消息用于触发压缩，生成摘要时仍需完整前缀以继承上次状态。
 */
import { readTaskLogBlock } from './executor-task-log';
import type OpenAI from 'openai';
import { ExecutorContextCompressor, buildExecutorContextCompressionInstruction } from './executor-context-compressor';
import type {
  ExecutorCompressionNoticePayload,
  ExecutorContextCompressionBlock,
  ExecutorContextCompressionFacts,
} from './executor-context-compressor';
import type { ModelConfig } from '../llm/openai-client';

export { buildExecutorContextCompressionInstruction };
export type { ExecutorCompressionNoticePayload };

/** 执行智能体压缩阈值，1K = 1024 token。 */
const EXECUTOR_COMPRESSION_THRESHOLD_UNITS: Record<string, number> = {
  '64K': 64 * 1024,
  '128K': 128 * 1024,
  '256K': 256 * 1024,
};

/** 未设置或非法档位不启用压缩。 */
export function parseExecutorCompressionThreshold(value: string | undefined | null): number | null {
  const key = typeof value === 'string' ? value.trim() : '';
  return Object.prototype.hasOwnProperty.call(EXECUTOR_COMPRESSION_THRESHOLD_UNITS, key)
    ? EXECUTOR_COMPRESSION_THRESHOLD_UNITS[key]
    : null;
}

/** 适配器历史驻留只读探测（duck-typing）：无 getter 的适配器缺省 'client'（可压缩）。
 *  ResponsesAdapter 实现该只读 getter；CC 适配器零改动即落缺省分支。 */
export function resolveAdapterHistoryResidency(adapter: unknown): 'client' | 'server' {
  const holder = adapter as { readonly historyResidency?: unknown } | null;
  return holder && holder.historyResidency === 'server' ? 'server' : 'client';
}

/** 仅统计固定前缀之后的正文、思考、工具名称和参数。工具结果在正文中。 */
function measureIncrement(messages: readonly OpenAI.Chat.ChatCompletionMessageParam[]) {
  const chinese = /[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u;
  let zh = 0;
  let other = 0;
  function count(text: string) {
    for (const char of text) {
      if (chinese.test(char)) zh++;
      else other++;
    }
  }
  for (let i = 2; i < messages.length; i++) {
    const message = messages[i];
    if (typeof message.content === 'string') count(message.content);
    else if (Array.isArray(message.content)) {
      for (const part of message.content) if (part.type === 'text') count(part.text);
    }
    if (message.role !== 'assistant') continue;
    if ('reasoning_content' in message && typeof message.reasoning_content === 'string') count(message.reasoning_content);
    for (const call of message.tool_calls ?? []) {
      if (call.type !== 'function') continue;
      count(call.function.name);
      count(call.function.arguments);
    }
  }
  return { beforeChars: zh + other, tokens: zh / 1.5 + other / 4 };
}

export function decideExecutorContextCompression(
  messages: readonly OpenAI.Chat.ChatCompletionMessageParam[],
  adapter: unknown,
  signal: AbortSignal | undefined,
  readThreshold: () => string,
): ExecutorContextCompressionFacts | null {
  const thresholdLabel = readThreshold();
  const thresholdTokens = parseExecutorCompressionThreshold(thresholdLabel);
  if (thresholdTokens === null || signal?.aborted || messages.length <= 2) return null;
  if (resolveAdapterHistoryResidency(adapter) === 'server') return null;

  const { beforeChars, tokens } = measureIncrement(messages);
  if (tokens < thresholdTokens) return null;
  return { thresholdLabel, beforeMessageCount: messages.length, beforeChars };
}

export interface ExecutorContextCompressionRunnerOptions {
  /** runtimeMessages 原引用（原位重建容器；与 store.modelMessages/适配器入参同引用） */
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  /** ProtocolAdapter 实例（duck-typing 只读探测，不 import 适配器类型——保持本模块零适配器耦合） */
  adapter: unknown;
  signal?: AbortSignal;
  /** 每轮现读阈值（注入 getter：() => configManager.getSettings().executorContextCompressionThreshold） */
  readThreshold: () => string;
  /** 压缩模型三键（options.assistantConfig.executorModel，任务内冻结快照） */
  modelConfig: ModelConfig;
  /** 任务最初形态基准（executor-agent 创建时冻结） */
  originalSystemMessage: OpenAI.Chat.ChatCompletionMessageParam;
  originalUserContent: string;
  /** 当前委派任务的独立目录，与 write_task_log 相同。 */
  finalOutputDir?: string;
  /** 通知出口（executor-agent 注入：recordSession?.appendContextCompressionNotice） */
  onNotice: (payload: ExecutorCompressionNoticePayload) => void;
}

/** 每任务独立持有背景块。只在成功写入日志后或触发压缩时读盘。 */
export function createExecutorContextCompressionRunner(
  options: ExecutorContextCompressionRunnerOptions,
): { step: () => Promise<void>; markTaskLogChanged: () => void } {
  const { messages, adapter, signal, readThreshold, modelConfig,
          originalSystemMessage, originalUserContent, onNotice } = options;
  const compressor = new ExecutorContextCompressor({ signal, modelConfig, onNotice });
  let background = '';
  let logChanged = false;
  return {
    markTaskLogChanged: () => { logChanged = true; },
    step: async () => {
      const facts = decideExecutorContextCompression(messages, adapter, signal, readThreshold);
      if (!facts && !logChanged) return;
      // 服务端续接无法替换已发送的前缀，新日志仍随正常工具结果送达。
      if (signal?.aborted || resolveAdapterHistoryResidency(adapter) === 'server') return;
      const log = await readTaskLogBlock(options.finalOutputDir);
      if (signal?.aborted) return;
      const user = buildTaskMessage(originalUserContent, background, log);
      if (!facts) {
        messages[1] = user;
      } else {
        // 用最新日志和上次背景生成独立快照。失败或中止时不改动任何原消息。
        const snapshot = messages.slice();
        snapshot[1] = user;
        const block = await compressor.compress(snapshot, facts);
        if (block === null || signal?.aborted) return;
        background = block;
        applyCompressedBlock(messages, originalSystemMessage, originalUserContent, background, log);
      }
      logChanged = false;
    },
  };
}

function buildTaskMessage(task: string, background: string, log: string): OpenAI.Chat.ChatCompletionUserMessageParam {
  return { role: 'user', content: [task, background, log].filter(Boolean).join('\n\n') };
}

/** 原位写回共享数组。始终从原任务书构建两条消息，避免嵌套旧块。 */
export function applyCompressedBlock(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  originalSystemMessage: OpenAI.Chat.ChatCompletionMessageParam,
  originalUserContent: string,
  block: ExecutorContextCompressionBlock,
  log = '',
): void {
  messages.splice(0, messages.length, originalSystemMessage, buildTaskMessage(originalUserContent, block, log));
}
