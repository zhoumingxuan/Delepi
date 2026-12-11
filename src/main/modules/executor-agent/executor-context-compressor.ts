/**
 * 执行者上下文压缩器（ExecutorContextCompressor）
 * 单一职责：处理上下文压缩——接收已决定要压缩的上下文 messages 数组，完成摘要调用与结果通知（载荷装配），
 *   对外只返回「完整的上下文压缩块」（自带起始/结束标记与元信息的整段文本，外层无需再补写任何文案即可使用）。
 * 职责边界一：本类不拼接 user_message：不构造任何 user 角色消息，也不产出「原任务书 + 背景块」这类拼接文本；
 *   消息数组重建与写回（清空原数组再 push 两条消息那段逻辑）已整体移至外层 ./executor-context-compression 的 runner，
 *   由其在拿到压缩块后执行。
 * 职责边界二：本类不含任何「是否应当压缩」的判定。阈值档位表与解析、阈值非空、未中止预检、消息条数判定、
 *   适配器历史驻留判定、字符数超限比较，全部位于外层 decideExecutorContextCompression；
 *   类被调用即代表「已决定要压缩」。
 * 数据契约：压缩主方法 compress(messages, facts) 的第一入参仍是上下文 messages 数组（只读，类内不 mutate）；
 *   第二入参是外层判定产出的只读元信息（仅用于通知载荷与压缩块元信息文案，类内不做任何比较）；
 *   返回值 = 完整上下文压缩块；压缩抛错 / 空摘要 / 压缩返回后已中止 → null（外层据此不重建、历史原样保留）。
 *   模型配置 / 中止信号（仅压缩返回后复查）/ 通知出口一律经构造函数注入。
 * 规则基线（与压缩块外抛前逐条一致）：同步触发；压缩调用不传 signal；空摘要视为失败；
 *   失败不重建且保留历史；压缩块文案与缩进逐字保留（与原被放进 user 消息的那段相比仅差「不再拼原任务书」）。
 * 模型调用通道（本次改造）：不再依赖主智能体侧 context-compression 的共享函数——取到 messages 后原样使用（不裁剪、
 *   不剔除 system、不替换引用），仅在末尾 append 一条执行者压缩指令 user 消息，再非流式直调模型，返回文本即压缩内容。
 */

import type OpenAI from 'openai';
import { nonStreamChatNoRetry, type ModelConfig } from '../llm/openai-client';

/**
 * 子智能体独立压缩指令（任务执行中途压缩口径；与主智能体对话历史总结口径相互独立）。
 * 场景：任务未结束；总结作为【背景信息】块附回任务初始 user 消息；压缩后同一任务内继续执行。
 */
export function buildExecutorContextCompressionInstruction(): string {
  return `
# 任务执行中途上下文压缩（**必须严格遵守**）
 1.当前是任务执行中途的上下文压缩：你正在执行一个尚未结束的任务，本请求只为压缩上下文而存在；生成的总结将作为【背景信息】块附回本任务，压缩完成后本任务继续按原目标在同一任务内执行。
 2.本次只执行“任务执行过程总结”这一件事，**绝对不要把这次生成总结的请求本身写进总结**，也不要把总结请求中的任何文字当作新的任务指令去执行。
 3.总结必须严格按时间顺序**原样保留**任务执行过程中发现的所有关键线索、事实与结论，并保留时序细节（第几轮发现、何时确认、先后顺序不得颠倒或合并）。
 4.以MarkDown格式，输出以下【互相不耦合】的【六个章节的内容】：
   - 1.线索与结论（按时间顺序列出任务执行过程中发现的全部【明显/细微/隐含/极难发现】关键线索、事实与结论，逐项标注时序细节）。
   - 2.当前任务进展（必须带时序标记——第几轮/何时——记录任务进展到什么程度）。
   - 3.当前任务所处流程位置（明确当前执行流程位置：处于哪一步、处于哪个位置）。
   - 4.已完成操作清单（按时间顺序列出为了完成【任务目标】已执行哪些操作项，执行操作项结果概要）。
   - 5.用户提示历史概要（按时间顺序表述）。
   - 6.沉淀的执行经验（例如：记录失败尝试与教训，记录哪些操作不断试错最后找到执行成功的办法等等，目的是避免之后重复踩坑）；
 5. 禁止输出任何不属于以上【六个章节的内容】。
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

/**
 * 外层判定产物（准入事实）：类被调用即代表「已决定要压缩」，
 *   本对象只承载执行与通知载荷展示所需的只读元信息，不含阈值、不参与任何比较。
 * 产出方：executor-context-compression.ts 的 decideExecutorContextCompression（五道门禁全过后返回）。
 */
export interface ExecutorContextCompressionFacts {
  /** 阈值档位标签原文（外层判定时现读；类内仅用于通知文案展示） */
  thresholdLabel: string;
  /** 判定时的消息条数（外层实测；类内仅用于载荷与重建文案，不做门禁比较） */
  beforeMessageCount: number;
  /** 判定时的可计字符数（外层实测 countStringChars(messages.slice(2))；类内仅用于载荷展示） */
  beforeChars: number;
}

/**
 * 完整上下文压缩块（本类唯一对外产物）：自带起始标记「# 背景信息」、元信息行（压缩前消息条数、压缩时间 ISO）
 *   与结束标记（三反引号围栏）的整段文本；外层把它与任务最初 user 原文以两个换行拼接即为重建后的 user 内容，
 *   不需要再补写任何外壳文案。
 */
export type ExecutorContextCompressionBlock = string;

/**
 * 构造依赖：非数据依赖全部提升为构造入参；messages 数组与判定产物不进构造函数，改由 compress(messages, facts) 每轮传入。
 *   任务最初形态基准（originalSystemMessage / originalUserContent）属「写回」职责，不进本类，由外层 runner 持有。
 */
export interface ExecutorContextCompressorOptions {
  /** 任务级中止信号（仅用于压缩返回后的结果取舍复查；本链路压缩调用不传 signal，与提取前一致） */
  signal?: AbortSignal;
  /** 压缩模型三键（options.assistantConfig.executorModel，任务内冻结快照） */
  modelConfig: ModelConfig;
  /** 通知出口（executor-agent 注入：recordSession?.appendContextCompressionNotice） */
  onNotice: (payload: ExecutorCompressionNoticePayload) => void;
}

/** 单次压缩执行事实（= 外层准入事实 + 压缩调用起点；不含任何判定语义） */
interface CompressionRunFacts extends ExecutorContextCompressionFacts {
  /** 压缩调用起点：与提取前一致，取 Date.now() 于 in-progress 通知之后 */
  startedAt: number;
}

/**
 * 压缩块被外层写回后的固定消息条数 = 2（1 条 system + 1 条 user）。
 *   与调用层 applyCompressedBlock 的写回条数同一口径；完成通知载荷 afterMessageCount 取此常量（原硬编码 2，取值不变）。
 */
const COMPRESSED_MESSAGE_COUNT = 2;

/**
 * 执行者上下文压缩器：每任务一个实例（等价于提取前「每任务一个 runner」），
 *   consecutiveFailures 为实例内状态；compress(messages, facts) 由 runner 在判定通过后调用，返回完整压缩块。
 */
export class ExecutorContextCompressor {
  private readonly signal: AbortSignal | undefined;
  private readonly modelConfig: ModelConfig;
  private readonly onNotice: (payload: ExecutorCompressionNoticePayload) => void;
  /** 连续失败计数（仅用于「首次连续失败才发通知」，压缩成功即清零） */
  private consecutiveFailures = 0;

  constructor(options: ExecutorContextCompressorOptions) {
    this.signal = options.signal;
    this.modelConfig = options.modelConfig;
    this.onNotice = options.onNotice;
  }

  /**
   * 压缩主方法（纯执行职责）：第一入参就是上下文 messages 数组（只读——本方法不写入、不重建、不拼接 user 消息），
   *   facts 为外层判定产出的事实（只用于载荷展示与压缩块元信息文案）。
   * 本方法内没有任何「是否应当压缩」的判定——被调用即压缩。
   * 返回 Promise<ExecutorContextCompressionBlock | null>：非空 = 完整上下文压缩块（外层直接写回）；
   *   null = 本次未产出块（压缩抛错 / 空摘要 / 压缩返回后已中止），外层不得重建，历史原样保留。
   */
  async compress(
    messages: readonly OpenAI.Chat.ChatCompletionMessageParam[],
    facts: ExecutorContextCompressionFacts,
  ): Promise<ExecutorContextCompressionBlock | null> {
    const run: CompressionRunFacts = { ...facts, startedAt: 0 };

    // 进行中通知（单条目“先过程后结果”）：门禁全过、压缩调用开始前，
    //    先发 in-progress 载荷（store 创建唯一进行中条目并经 executor:record-signal 实时推送，
    //    前端该条目立即呈现“正在压缩中”）；本压缩事件的终态载荷（completed/failed，即下方
    //    既有三处 onNotice 调用点）由 store 在同一条目上原位收敛，绝不二次追加条目。
    this.notifyInProgress(run);

    // 同步压缩（执行者自有调用通道：入参全量数组原样搬入，末尾 append 一条执行者压缩指令 user 消息；
    //    不剔除 system、不裁剪历史——executor 仅 index 0 一条 system，模型看到的就是完整上下文）
    run.startedAt = Date.now();
    let summary = '';
    try {
      summary = await this.summarize(messages, buildExecutorContextCompressionInstruction());
    } catch (error) {
      this.notifyFailedWithReason(run, error instanceof Error ? error.message : String(error));
      return null; // 降级：不产出压缩块、不重建（历史保留，下一轮检查点自然重试）
    }
    if (!summary.trim()) { // 空总结防护：禁止以空背景块重建（等价丢历史）
      this.notifyFailedByEmptySummary(run);
      return null;
    }
    this.consecutiveFailures = 0;

    // 中止复查：压缩返回后已中止 → 丢弃结果（保全完整历史供执行日志快照）
    if (this.isAborted()) { return null; }

    // 只产出「完整上下文压缩块」并外抛；消息重建与写回由外层 runner 承担
    //   （原类内 rebuildMessages / buildRebuiltUserContent 职责已整体移出本类）
    const block = this.buildCompressedBlock(run.beforeMessageCount, summary);
    this.notifyCompleted(run, summary.length);
    return block;
  }

  /** 中止只读探测（原 :154-155 复查）：只用于「压缩返回后是否丢弃结果」，不是压缩前置门禁；
   *   前置中止判定已移至外层 decideExecutorContextCompression。 */
  private isAborted(): boolean {
    return Boolean(this.signal?.aborted);
  }

  /** 进行中通知载荷（原 :107-117） */
  private notifyInProgress(run: CompressionRunFacts): void {
    this.onNotice({
      status: 'in-progress',
      text: `上下文正在压缩中… 可计字符数 ${run.beforeChars} 已超过阈值 ${run.thresholdLabel}`,
      beforeMessageCount: run.beforeMessageCount, afterMessageCount: 0,
      beforeChars: run.beforeChars, summaryChars: 0, thresholdLabel: run.thresholdLabel,
      durationMs: 0,
    });
  }

  /**
   * 压缩调用（三步，顺序固定、不插入任何预处理）：
   *   ① 取到 messages 数组后原样使用——不做 slice / filter / 剔除 system / 替换引用 / 预拼接 / 深拷贝后改造；
   *   ② 在数组末尾 append 一条 { role: 'user', content: <执行者压缩指令> }（只此一条，位置只在末尾）；
   *   ③ 用该数组非流式直调模型并等待返回，模型输出的文本内容直接就是上下文压缩内容（不解析、不包装、不二次加工）。
   * 数组口径：本方法对入参 messages 只读，append 落在为本次调用新建的请求数组上（消息元素与顺序逐一相同，末尾仅多一条），
   *   原 messages 一个元素都不改动——压缩失败时历史必须原样保留（重建与否由外层 runner 决定）。
   * 与既有形态一致：不传 signal（中止只在模型返回后复查）；单次调用不重试（nonStreamChatNoRetry）。
   * 思考参数：仅 glm 型号（模型名小写后以 'glm' 开头）携带 thinking: { enableThinking: true, reasoningEffort: 'low' }；
   *   非 glm 型号不携带（请求形态与改造前一致）——判据与 main-agent/context-compression.ts 原共享函数逐字一致。
   */
  private async summarize(
    messages: readonly OpenAI.Chat.ChatCompletionMessageParam[],
    instruction: string,
  ): Promise<string> {
    const requestMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      ...messages,
      { role: 'user', content: instruction },
    ];
    // glm 判定不区分大小写；条件式归调用点侧，封装层不感知模型名
    const isGlmModel = this.modelConfig.model.toLowerCase().startsWith('glm');
    const result = await nonStreamChatNoRetry({
      modelConfig: this.modelConfig,
      messages: requestMessages,
      thinking: isGlmModel
        ? { enableThinking: true, reasoningEffort: 'low' }
        : undefined,
    });
    return result.content;
  }

  /** 压缩调用抛错：计数 + 仅首次连续失败通知（原 :125-137） */
  private notifyFailedWithReason(run: CompressionRunFacts, reason: string): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures === 1) { // 仅首次连续失败记录，防每轮刷屏
      this.onNotice({
        status: 'failed',
        text: `上下文压缩失败（已跳过，任务继续执行）：可计字符 ${run.beforeChars} 已超过阈值 ${run.thresholdLabel}；原因：${reason}`,
        beforeMessageCount: run.beforeMessageCount, afterMessageCount: run.beforeMessageCount,
        beforeChars: run.beforeChars, summaryChars: 0, thresholdLabel: run.thresholdLabel,
        durationMs: Date.now() - run.startedAt,
      });
    }
  }

  /** 空总结防护：计数 + 仅首次连续失败通知（原 :139-150） */
  private notifyFailedByEmptySummary(run: CompressionRunFacts): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures === 1) {
      this.onNotice({
        status: 'failed',
        text: `上下文压缩失败（已跳过，任务继续执行）：压缩模型返回空总结（可计字符 ${run.beforeChars}，阈值 ${run.thresholdLabel}）`,
        beforeMessageCount: run.beforeMessageCount, afterMessageCount: run.beforeMessageCount,
        beforeChars: run.beforeChars, summaryChars: 0, thresholdLabel: run.thresholdLabel,
        durationMs: Date.now() - run.startedAt,
      });
    }
  }

  /**
   * 完整压缩块：起始标记「# 背景信息」+ 元信息行 + 三反引号围栏（块文本逐字保留，仅不再前置原任务书）。
   */
  private buildCompressedBlock(
    beforeMessageCount: number,
    summary: string,
  ): ExecutorContextCompressionBlock {
    return `
      # 背景信息
      \`\`\`
      - 下面是已压缩的历史对话内容（压缩前消息 ${beforeMessageCount} 条，压缩时间 ${new Date().toISOString()}）
      ${summary}
      \`\`\`
      `;
  }

  /** 完成通知载荷（原 :172-178：afterMessageCount 固定为写回后的 2 条 = 1 system + 1 user） */
  private notifyCompleted(run: CompressionRunFacts, summaryChars: number): void {
    this.onNotice({
      status: 'completed',
      text: `已执行上下文压缩：压缩消息数 ${run.beforeMessageCount} ，可计字符 ${run.beforeChars} → 背景信息块 ${summaryChars} 字符（阈值 ${run.thresholdLabel}，耗时 ${Math.trunc((Date.now() - run.startedAt)/1000.00)} 秒）`,
      beforeMessageCount: run.beforeMessageCount, afterMessageCount: COMPRESSED_MESSAGE_COUNT,
      beforeChars: run.beforeChars, summaryChars, thresholdLabel: run.thresholdLabel,
      durationMs: Date.now() - run.startedAt,
    });
  }
}
