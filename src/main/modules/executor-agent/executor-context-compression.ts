/**
 * 子智能体上下文压缩（executorContextCompressionThreshold 运行时消费）
 * 职责划分（判定、装配与消息写回在本文件，压缩执行在类内）：
 *   1)「是否应当执行压缩」的判定整体在本文件：阈值档位表 EXECUTOR_COMPRESSION_THRESHOLD_UNITS、
 *      解析 parseExecutorCompressionThreshold、驻留探测 resolveAdapterHistoryResidency、
 *      策略函数 decideExecutorContextCompression（五道门禁），以及 runner 的 step 外壳；
 *   2)「处理上下文压缩」在 ./executor-context-compressor 的 ExecutorContextCompressor 类内
 *      （摘要调用、通知载荷装配，对外只返回完整上下文压缩块）；runner 只在判定通过后调用它——类被调用即代表已决定压缩；
 *   3)「消息重建与写回」在本文件 applyCompressedBlock：拿到类返回的完整压缩块后，原位 mutate 重建为固定 2 条
 *      （index 0 = 任务创建时冻结的 system 原对象，index 1 = 原任务书 + 压缩块拼成的 user 消息）。
 * 判定内容与顺序（与提取前逐条一致，不重排、不改短路）：阈值非空 → 未中止 → 消息数>2
 *   → 适配器非 server 驻留 → 字符数超限；''/非法阈值=零行为；仅客户端驻留（CC / Responses store=false）可压缩；
 *   统计口径=slice(2) 字符数。调用方 executor-agent.ts 零改动（仍只创建 runner、每轮 await step()）。
 */

import type OpenAI from 'openai';
import { ExecutorContextCompressor, buildExecutorContextCompressionInstruction } from './executor-context-compressor';
import type {
  ExecutorCompressionNoticePayload,
  ExecutorContextCompressionBlock,
  ExecutorContextCompressionFacts,
} from './executor-context-compressor';
import { countStringChars } from '../main-agent/context-compression';
import type { ModelConfig } from '../llm/openai-client';

/** 既有对外导出原样再导出（符号名与类型签名不变；实现分布见文件头职责划分） */
export { buildExecutorContextCompressionInstruction };
export type { ExecutorCompressionNoticePayload };

/** 阈值档位表（K=1024，对齐既有 CONTEXT_COMPRESSION_THRESHOLD_CHARS=65536 即 "64KB" 口径） */
const EXECUTOR_COMPRESSION_THRESHOLD_UNITS: Record<string, number> = {
  '64K': 64 * 1024,
  '128K': 128 * 1024,
  '256K': 256 * 1024,
};

/** '' / 非法值 → null（=不设置=完全保持现状）；合法档位 → 字符数阈值 */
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

/**
 * 「是否应当执行压缩」的外层判定（原 step() 内的五道前置门禁，整体搬出执行类，内容与顺序逐条不变）。
 * 任一条不满足 → 返回 null：本轮不压缩（不通知、不调用压缩、不触碰 messages）。
 * 返回：null=不压缩；非空=准入事实（只含通知载荷展示所需的元信息，原样交给 ExecutorContextCompressor.compress）。
 */
export function decideExecutorContextCompression(
  messages: readonly OpenAI.Chat.ChatCompletionMessageParam[],
  adapter: unknown,
  signal: AbortSignal | undefined,
  readThreshold: () => string,
): ExecutorContextCompressionFacts | null {
  // 门禁① 阈值非空（原 :92-95；类内旧 :127-130）：阈值现读，''/非法 → 零行为
  const thresholdLabel = readThreshold();
  const thresholdChars = parseExecutorCompressionThreshold(thresholdLabel);
  if (thresholdChars === null) { return null; }
  // 门禁② 未中止（原 :96-97；类内旧 :131-132）：中止即不压缩（压缩调用本身仍不传 signal）
  if (signal?.aborted) { return null; }
  // 门禁③ 消息条数 > 2（原 :98-99；类内旧 :133-134）：初始形态短路（计数必 0）
  if (messages.length <= 2) { return null; }
  // 门禁④ 适配器非 server 驻留（原 :100-101 规则1；类内旧 :135-136）：服务端驻留=Responses stateful → 跳过
  if (resolveAdapterHistoryResidency(adapter) === 'server') { return null; }
  // 门禁⑤ 字符数超限（原 :102-105 规则2；类内旧 :137-140）：统计口径与比较运算符原样保留
  const beforeMessageCount = messages.length;
  const beforeChars = countStringChars(messages.slice(2));
  if (beforeChars <= thresholdChars) { return null; }
  return { thresholdLabel, beforeMessageCount, beforeChars };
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
  /** 通知出口（executor-agent 注入：recordSession?.appendContextCompressionNotice） */
  onNotice: (payload: ExecutorCompressionNoticePayload) => void;
}

/**
 * 每任务一个 runner；step() = 每轮循环检查点。
 * 判定在外层完成（decideExecutorContextCompression），执行类只接收判定通过的事实与 messages；
 * 判定不通过时 step 直接返回，与提取前「判定不过即 return」完全等价。
 */
export function createExecutorContextCompressionRunner(
  options: ExecutorContextCompressionRunnerOptions,
): { step: () => Promise<void> } {
  const { messages, adapter, signal, readThreshold, modelConfig,
          originalSystemMessage, originalUserContent, onNotice } = options;
  // 执行类只注入压缩执行/载荷所需的运行期依赖：adapter 与 readThreshold 属判定侧，
  //   originalSystemMessage / originalUserContent 属写回侧，均不进类
  const compressor = new ExecutorContextCompressor({
    signal,
    modelConfig,
    onNotice,
  });
  // step 返回值与提取前一致（Promise<void>）；messages 在创建期捕获引用，与提取前解构语义一致
  return {
    step: async () => {
      const facts = decideExecutorContextCompression(messages, adapter, signal, readThreshold);
      if (!facts) { return; }
      const block = await compressor.compress(messages, facts);
      if (block === null) { return; } // 失败/空摘要/已中止：不重建，历史原样保留（下一轮检查点自然重试）
      // 写回职责（原类内 rebuildMessages / buildRebuiltUserContent）：在类外完成，块文本与任务书拼接口径不变
      applyCompressedBlock(messages, originalSystemMessage, originalUserContent, block);
    },
  };
}

/**
 * 压缩块写回（被动通道在压缩完成后立即调用）：
 *   user 内容 = 原任务书原文 + 「# 背景信息」压缩块（两块之间两个换行，与改造前 join('\n\n') 同口径）；
 *   原位 mutate 重建为固定 2 条——index 0 = 任务创建时冻结的 system 原对象（同一引用），index 1 = 该 user 消息。
 * 原位 mutate 原因：messages 与 runtimeMessages / store.modelMessages / 协议适配器入参三处同引用，禁止新建数组替换。
 */
export function applyCompressedBlock(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  originalSystemMessage: OpenAI.Chat.ChatCompletionMessageParam,
  originalUserContent: string,
  block: ExecutorContextCompressionBlock,
): void {
  const rebuiltUserContent = [originalUserContent, block].join('\n\n');
  messages.length = 0; // 原位 mutate：三方同引用不变
  messages.push(originalSystemMessage, { role: 'user', content: rebuiltUserContent });
}
