import type OpenAI from 'openai';
import { formatCurrentDateTime } from '../../utils/helper';
import { nonStreamChatNoRetry, type ModelConfig } from '../llm/openai-client';

/** 任务中途的执行摘要，与主智能体的会话总结相互独立。 */
export function buildExecutorContextCompressionInstruction(protocol: ExecutorContextCompressorOptions['deliveryProtocol'] = 'report'): string {
  return `
【上下文压缩指令】
\`\`\`
- 【执行范围】本次仅压缩上下文，必须【零工具调用】。此前指令的未执行部分归入【待执行项】。
- 【前置步骤】对所有已写入的任务日志，逐条按【时间｜类型｜内容】重点标记。
- 【核对进度】【当前任务日志】已包含本段写入的对应记录。结合执行记录核对进度，更新原【背景信息】。原任务书与未压缩消息另行保留。
- 【保留范围】保留影响后续执行或验收的事实、线索、结论、时间及视觉等其他有效特征，即使本轮未再提及。
- 【依据标注】关键事实和结论就地标注来源、复查位置、事件时间及适用范围。保留原时区，时间不明时仅记先后，禁止用压缩时间代替事件时间。
- 【结论修正】保留原判断、修正时间及依据。证据不足或冲突时标为【待核实】。

仅输出以下 Markdown 章节
1. 【上下文概要】按事件发生顺序延续原时间线，保留任务边界、关键决策及依据、执行路径变化和阶段性结论。
2. 【执行位置】截至本段记录末尾的技能、流程节点、处理对象、最近一步操作及其与【任务目标】相关的结果。
3. 【阶段性成果】按【任务目标】列出实际变更和产物位置，区分【已执行】与【已核验】，注明核验方法、范围和结果。
4. 【有效信息】保留【专业领域】的关键术语、各对象的差异与例外。关键数值保留原值、单位和计算口径。路径、参数、编号等按原文保留，区分【本机环境】与【目标环境】。${protocol === 'report' ? '若已成功读取【权威简报】，将最近一次返回的 data.current_report_id 原样保留为 report_id。' : ''}
5. 【执行阻塞】触发条件、关键报错、已尝试的方法及结果、是否解除。
6. 【提示处理】按时序记录【用户提示】${protocol === 'report' ? '和【系统核验提示】' : ''}中的要求、修正及落实情况。
7. 【待执行项】逐项列出未完成或未核验的要求、前置条件、下一步操作及验收依据。

各章节仅记录【保留范围】内的信息，省略筛选过程。
\`\`\`
`.trim();
}

/** 通知载荷（store 落显示视图的唯一入参形态；字段与 shared 条目一一对应） */
export interface ExecutorCompressionNoticePayload {
  status: 'in-progress' | 'completed' | 'failed';
  text: string;
  beforeMessageCount: number;
  afterMessageCount: number;
  beforeChars: number;
  summaryChars: number;
  thresholdLabel: string;
  durationMs: number;
}

/** 本轮压缩通知使用的任务档位和压缩前统计。 */
export interface ExecutorContextCompressionFacts {
  thresholdLabel: string;
  beforeMessageCount: number;
  /** 压缩前全部增量消息的正文、思考和工具内容字符数。 */
  beforeChars: number;
}

export type ExecutorContextCompressionBlock = string;

export interface ExecutorContextCompressorOptions {
  deliveryProtocol?: import('@shared/role-tools').DeliveryType['protocol'];
  signal?: AbortSignal;
  modelConfig: ModelConfig;
  onNotice: (payload: ExecutorCompressionNoticePayload) => void;
}

/** 只生成背景块。是否触发及如何重建共享数组由 runner 负责。 */
export class ExecutorContextCompressor {
  private readonly options: ExecutorContextCompressorOptions;
  private consecutiveFailures = 0;

  constructor(options: ExecutorContextCompressorOptions) {
    this.options = options;
  }

  async compress(
    messages: readonly OpenAI.Chat.ChatCompletionMessageParam[],
    facts: ExecutorContextCompressionFacts,
  ): Promise<ExecutorContextCompressionBlock | null> {
    const { modelConfig, signal, onNotice } = this.options;
    const { beforeMessageCount, thresholdLabel } = facts;
    const compressed = messages.length - 2;
    const retained = beforeMessageCount - messages.length;
    const startedAt = Date.now();
    // 连续重试不再创建进行中条目，以免失败通知被抑制后留下未结束的条目。
    if (this.consecutiveFailures === 0) {
      onNotice({
        ...facts, status: 'in-progress', afterMessageCount: 0, summaryChars: 0, durationMs: 0,
        text: `上下文已达 ${thresholdLabel} 的 7/8，正在压缩较早的 ${compressed} 条消息…`,
      });
    }

    let summary: string;
    try {
      const result = await nonStreamChatNoRetry({
        modelConfig,
        signal,
        messages: [...messages, { role: 'user', content: buildExecutorContextCompressionInstruction(this.options.deliveryProtocol) }],
        thinking: modelConfig.model.toLowerCase().startsWith('glm')
          ? { enableThinking: true, reasoningEffort: 'low' }
          : undefined,
      });
      // 截断的摘要可能恰好丢失末尾的待执行项，不能据此丢弃历史。
      if (result.finishReason === 'length' || result.finishReason === 'content_filter') {
        throw new Error(`模型未返回完整摘要（${result.finishReason}）`);
      }
      if (result.toolCalls?.length) throw new Error('压缩模型返回了工具调用');
      summary = result.content.trim();
      if (!summary) throw new Error('压缩模型返回空总结');
    } catch (error) {
      if (signal?.aborted) return null;
      // 连续失败仅提示一次，避免逐轮刷屏。
      if (++this.consecutiveFailures === 1) {
        const reason = error instanceof Error ? error.message : String(error);
        onNotice({
          ...facts, status: 'failed', afterMessageCount: beforeMessageCount, summaryChars: 0,
          durationMs: Date.now() - startedAt,
          text: `上下文压缩失败（已保留历史，任务继续执行）：${reason}`,
        });
      }
      return null;
    }
    if (signal?.aborted) return null;
    this.consecutiveFailures = 0;
    // 使用逐行引用，摘要内的代码围栏或同名标题不会与任务书和日志块混淆。
    const block = [
      '# 背景信息',
      `压缩时间：${formatCurrentDateTime()}`,
      summary.replace(/\r\n?/g, '\n').replace(/^/gm, '> '),
    ].join('\n');
    const durationMs = Date.now() - startedAt;
    onNotice({
      ...facts, status: 'completed', afterMessageCount: 2 + retained, summaryChars: block.length, durationMs,
      text: `已压缩 ${compressed} 条消息${retained ? `，保留最近 ${retained} 条原文` : ''}。`,
    });
    return block;
  }
}
