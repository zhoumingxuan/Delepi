/**
 * 执行子智能体的固定前缀为 system 和首条 user（原任务书 + 背景信息 + 当前任务日志）。
 * 只有增量消息用于触发压缩，生成摘要时仍需完整前缀以继承上次状态。
 */
import { readTaskLogBlock } from './executor-task-log';
import { compressionCount, measureMessages } from '../llm/compression-window';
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

  const { chars: beforeChars, tokens } = measureMessages(messages, 2);
  if (tokens < thresholdTokens) return null;
  return { thresholdLabel, beforeMessageCount: messages.length, beforeChars };
}

export interface ExecutorContextCompressionRunnerOptions {
  deliveryProtocol?: import('@shared/role-tools').DeliveryType['protocol'];
  /** runtimeMessages 原引用（原位重建容器；与 store.modelMessages/适配器入参同引用） */
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  /** ProtocolAdapter 实例（duck-typing 只读探测，不 import 适配器类型——保持本模块零适配器耦合） */
  adapter: unknown;
  signal?: AbortSignal;
  /** 读取本次任务启动时所选模型方案的压缩阈值。 */
  readThreshold: () => string;
  /** 压缩模型三键（options.assistantConfig.executorModel，任务内冻结快照） */
  modelConfig: ModelConfig;
  /** 任务最初形态基准（executor-agent 创建时冻结） */
  originalSystemMessage: OpenAI.Chat.ChatCompletionMessageParam;
  originalUserContent: string;
  /** 当前委派任务的独立目录，与 write_task_log 相同。 */
  taskWorkspaceDir?: string;
  /** 通知出口（executor-agent 注入：recordSession?.appendContextCompressionNotice） */
  onNotice: (payload: ExecutorCompressionNoticePayload) => void;
}

/** 每任务独立持有背景块。只在成功写入日志后或触发压缩时读盘。 */
export function createExecutorContextCompressionRunner(
  options: ExecutorContextCompressionRunnerOptions,
): { step: () => Promise<void>; markTaskLogChanged: () => void } {
  const { messages, adapter, signal, readThreshold, modelConfig,
          originalSystemMessage, originalUserContent, onNotice } = options;
  const compressor = new ExecutorContextCompressor({ signal, modelConfig, onNotice, deliveryProtocol: options.deliveryProtocol });
  let background = '';
  let logChanged = false;
  return {
    markTaskLogChanged: () => { logChanged = true; },
    step: async () => {
      const facts = decideExecutorContextCompression(messages, adapter, signal, readThreshold);
      const count = facts ? compressionCount(messages.slice(2)) : 0;
      if (!count && !logChanged) return;
      // 服务端续接无法替换已发送的前缀，新日志仍随正常工具结果送达。
      if (signal?.aborted || resolveAdapterHistoryResidency(adapter) === 'server') return;
      const log = await readTaskLogBlock(options.taskWorkspaceDir);
      if (signal?.aborted) return;
      const user = buildTaskMessage(originalUserContent, background, log);
      if (!facts || !count) {
        messages[1] = user;
      } else {
        // 摘要请求只包含固定前缀和旧消息。保留的原对象仍关联 Responses 的原始输出。
        const end = 2 + count;
        const snapshot = messages.slice(0, end);
        snapshot[1] = user;
        const block = await compressor.compress(snapshot, facts);
        if (block === null || signal?.aborted) return;
        background = block;
        applyCompressedBlock(messages, originalSystemMessage, originalUserContent, background, log, end);
      }
      logChanged = false;
    },
  };
}

function buildTaskMessage(task: string, background: string, log: string): OpenAI.Chat.ChatCompletionUserMessageParam {
  return { role: 'user', content: [task, background, log].filter(Boolean).join('\n\n') };
}

/** 仅替换送去压缩的前缀，保留共享数组和最近消息的对象引用。 */
export function applyCompressedBlock(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  originalSystemMessage: OpenAI.Chat.ChatCompletionMessageParam,
  originalUserContent: string,
  block: ExecutorContextCompressionBlock,
  log: string,
  end: number,
): void {
  messages.splice(0, end, originalSystemMessage, buildTaskMessage(originalUserContent, block, log));
}
