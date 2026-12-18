/**
 * 执行子智能体核心模块
 * 
 *
 * 适配改动：
 * 1. import 路径从 @/lib/* 改为相对路径
 * 3. 工具执行环境沿用本次发送时的选择
 * 4. 最终输出协议保留
 * 5. 无 auth/user/login/server 代码
 */

import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type OpenAI from 'openai';

import { streamChat } from '../llm/openai-client';
import { initAdapterWithFallback, warnCodingPlanMismatch } from '../llm/adapters/adapter-factory';
import type { ProtocolAdapter, AdapterInitConfig } from '../llm/adapters/protocol-adapter';
import { isModelApiAbortError } from '../llm/model-retry';
import { buildRuntimeAssistantMessage } from './runtime-assistant-message';
import { buildExecutorSystemPrompt, buildExecutorSystemVerificationMessage, ensureExecutorSystemPromptDirectories, localPathNote } from './executor-system-prompt';
import { createExecutorContextCompressionRunner } from './executor-context-compression';
import { TASK_LOG_FILENAME, TASK_LOG_TYPE_VALUES } from './executor-task-log';
import {
  parseExecutorStructuredPayload,
} from './executor-structured-payload';
import type {
  ExecutorStructuredPayload,
} from './executor-structured-payload';
import type { AssistantRuntimeConfig } from './assistant-config';
import type { AppSettings } from '@shared/types/config';

import {
  executeToolCall,
  getExecutorOpenAITools,
  getDefaultEnabledExecutorToolNames,
} from '../../tools/executor-registry';
import {
  buildToolResult,
  stringifyToolResult,
  type ToolResult,
} from '../../tools/result';
import {
  type ToolRuntimeContext,
} from '../../tools/runtime-context';
import { createTaskJobList, reapTaskJobList } from '../../tools/task-job-list';
import {
  ensureErrorMessage,
  normalizeString,
  isRecord,
} from '../../utils/index';
import { formatCurrentDateTime } from '../../utils/helper';
import { getTeamMemberByNickname, toolsForExecutor } from '../../db';
import { mcpInventory } from '../../tools/role-mcp';
import { buildExecutorSkillInventorySection, resolveMemberSkillsDir } from '../skill-system/role-skills';
import {
  resolveExecutorToolProgressDisplayName,
  EXECUTOR_DELIVERY_TYPE_SET,
  EXECUTOR_DELIVERY_TYPE,
  DELIVERY_TYPE_AUTHORITATIVE_REPORT,
  DELIVERY_TYPE_AUTHORITATIVE_REPORT_LEGACY,
  EXECUTOR_INVALID_TOOL_CALL_NAME,
  ERR_DELEGATED_TASK_INVALID_INPUT,
  ERR_ABORTED,
  type ExecutorDeliveryType
} from '../../constants';
import { resolveConversationDir, resolveConversationOutputDir } from '../../utils/storage-paths';
import { isAbsoluteDirectory, projectDirectory, type ExecutionTarget } from '../../../shared/project-ssh';
import { deliverBriefDiff } from './brief-diff';
import {
  appendExecutionLogToolCall,
  attachExecutionLogPathToResult,
  completeExecutionLogToolCall,
  createExecutorExecutionLog,
  saveExecutionLogOnError,
  setExecutionLogStructuredOutput,
  type ExecutorExecutionLog,
  type ExecutorExecutionLogToolCall,
} from './executor-execution-log';
import type { ExecutorTaskRecordSession } from './executor-task-record-store';
/** 委派任务中携带的上传文件 */
export interface DelegatedUploadedFile {
  name: string;
  absolutePath: string;
  contentType?: string;
  size?: number;
}

type RuntimeMessage = OpenAI.Chat.ChatCompletionMessageParam;
type DelegateExecutorInput = {
  task_name?: unknown;
  member_nickname?: unknown;
  task_target?: unknown;
  task_boundary?: unknown;
  delivery_type?: unknown;
  delivery_spec?: unknown;
  context?: unknown;
  delivery_dir?: unknown;
};

type ExpectedDelivery = {
  deliveryType: ExecutorDeliveryType;
  deliveryDescription: string;
};

type ParsedDelegateExecutorInput = {
  taskName: string;
  memberNickname: string;
  taskTarget: string;
  taskBoundary: string[];
  contextData: string;
  expectedDelivery: ExpectedDelivery;
  deliveryDir?: string;
};

type ParsedDelegateExecutorInputResult = {
  input: ParsedDelegateExecutorInput | null;
  issues: string[];
};

type ExecutorRuntimeContext = Partial<ToolRuntimeContext>;

function extractAssistantReasoning(
  message: OpenAI.Chat.ChatCompletionMessage,
): string {
  const payload = message as {
    reasoning_content?: unknown;
    reasoning?: unknown;
  };
  const reasoning = payload.reasoning_content ?? payload.reasoning;

  return typeof reasoning === 'string' ? reasoning : '';
}

function normalizeExpectedDeliveryType(value: unknown): ExecutorDeliveryType | '' {
  const text = normalizeString(value);

  // 交付类型归一化：历史入参「简报」在 Set 校验之前归一为「权威简报」；
  // 只做别名→规范值的收窄映射，其余取值原样送入校验，不放宽对已删除类型与非法值的拒绝。
  const normalized =
    text === DELIVERY_TYPE_AUTHORITATIVE_REPORT_LEGACY
      ? DELIVERY_TYPE_AUTHORITATIVE_REPORT
      : text;

  return EXECUTOR_DELIVERY_TYPE_SET.has(normalized)
    ? normalized as ExecutorDeliveryType
    : '';
}
function normalizeTaskTarget(value: DelegateExecutorInput): unknown {
  const taskTarget = normalizeString(value.task_target);

  // 兼容映射：task_target 缺失或为空但 target 非空时，将 target 的值映射为 task_target
  const mapped =
    !taskTarget && normalizeString((value as Record<string, unknown>).target)
      ? (value as Record<string, unknown>).target
      : value.task_target;

  return mapped;
}

function collectExpectedDelivery(value: DelegateExecutorInput): ExpectedDelivery | null {
  const deliveryType = normalizeExpectedDeliveryType(value.delivery_type);
  const deliveryDescription = normalizeString(value.delivery_spec);

  if (!deliveryType || !deliveryDescription) {
    return null;
  }

  return {
    deliveryType,
    deliveryDescription,
  };
}

function collectTaskBoundaryDescriptions(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => normalizeString(item))
    .filter(Boolean);
}

/**
 * 参数校验报错信息用：把单个参数当前值原样序列化为展示文本（完整原样输出，不截断、不截取、不做预览包装）。
 * 仅用于错误消息文案组装，不参与任何校验判定。
 */
function formatParamCurrentValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function collectDelegateExecutorInputIssues(parsed: DelegateExecutorInput): string[] {
  const issues: string[] = [];
  const deliveryTypeAllowedValues = `[${EXECUTOR_DELIVERY_TYPE}]`;

  // 报错文案写法：精确指向失败的单个参数并输出其当前值——值缺失/为空时写“缺失（未提供）”，
  // 值非空时通过 formatParamCurrentValue 原样输出该参数当前值本身（不截断、不截取、不输出入参整体原文）
  if (!normalizeString(parsed.task_name)) {
    issues.push('task_name 缺失（未提供），期望为非空字符串');
  }

  if (!normalizeString(parsed.task_target)) {
    issues.push('task_target 缺失（未提供），期望为非空字符串（允许用同义字段 target 传入）');
  }

  if (!normalizeExpectedDeliveryType(parsed.delivery_type)) {
    issues.push(
      !normalizeString(parsed.delivery_type)
        ? `delivery_type 缺失（未提供），期望为以下之一：${deliveryTypeAllowedValues}`
        : `delivery_type 当前值 ${formatParamCurrentValue(parsed.delivery_type)} 不在允许范围 ${deliveryTypeAllowedValues}`
    );
  }

  if (!normalizeString(parsed.delivery_spec)) {
    issues.push('delivery_spec 缺失（未提供），期望为非空字符串');
  }

  if (!normalizeString(parsed.context)) {
    issues.push('context 缺失（未提供），期望为非空字符串');
  }

  // 人员存在性校验：member_nickname 非空时必须命中人员库（数据源与后续注入同源：getTeamMemberByNickname），
  // 查无此人直接判定本次委派失败，禁止向不存在的人员派发任务。
  const memberNickname = normalizeString(parsed.member_nickname);
  if (memberNickname) {
    let memberExists = true;
    try {
      memberExists = getTeamMemberByNickname(memberNickname) !== null;
    } catch (error) {
      // 查库异常不视为「不存在」（与人员注入段一致：仅告警不中止），存在性校验只对确定查无此人判失败
      console.warn(`[executor-agent] 校验人员信息失败，跳过人员存在性校验: ${ensureErrorMessage(error)}`);
    }
    if (!memberExists) {
      issues.push(
        `member_nickname 当前值 ${formatParamCurrentValue(parsed.member_nickname)} 在人员库中不存在，期望为【可委派任务的人员清单】内已存在的【人员昵称】`
      );
    }
  }

  return issues;
}

function buildDelegateExecutorInputIssueMessage(issues: string[]): string {
  if (!issues.length) {
    return '委派任务必填字段缺失或填写错误。';
  }

  return `委派任务必填字段缺失或填写错误：${issues.join('；')}。`;
}

function parseDelegateExecutorInput(rawArguments: string, target?: ExecutionTarget): ParsedDelegateExecutorInputResult {
  let rawParsed: unknown;
  try {
    rawParsed = rawArguments
      ? (JSON.parse(rawArguments) as unknown)
      : {};
  } catch (error) {
    // 纵深防御：rawArguments 非合法 JSON 时不再抛出 SyntaxError，
//   纵深防御：与下方七项校验失败一致，返回 {input: null, issues} 失败形态，
    // 使调用点（runDelegatedTask）之后的逻辑自然进入既有 INVALID_INPUT 失败路径
    if (error instanceof SyntaxError) {
      return {
        input: null,
        issues: ['arguments 当前值不是合法 JSON 文本（无法解析），期望为合法 JSON 对象字符串'],
      };
    }
    throw error;
  }

  if (!isRecord(rawParsed)) {
    const actualTypeName = Array.isArray(rawParsed)
      ? 'array'
      : rawParsed === null
        ? 'null'
        : typeof rawParsed;
    return {
      input: null,
      issues: [`arguments 当前值 ${formatParamCurrentValue(rawParsed)} 不是 JSON 对象（${actualTypeName} 类型），期望为 JSON 对象`],
    };
  }

  const parsed = rawParsed as DelegateExecutorInput;

  parsed.task_target = normalizeTaskTarget(parsed);

  const issues = collectDelegateExecutorInputIssues(parsed);
  const deliveryDir = typeof parsed.delivery_dir === 'string' ? parsed.delivery_dir.trim() : '';
  const remote = target?.kind === 'ssh';
  if (parsed.delivery_dir !== undefined && (typeof parsed.delivery_dir !== 'string' ||
      (deliveryDir && (!isAbsoluteDirectory(deliveryDir, remote) || (!remote && !path.isAbsolute(deliveryDir)))))) {
    issues.push(remote ? 'delivery_dir 须为【目标环境】的绝对路径、~ 或 ~/ 开头的路径' : 'delivery_dir 须为本机绝对路径');
  }

  const taskName = normalizeString(parsed.task_name);
  const memberNickname = normalizeString(parsed.member_nickname);
  const contextData = normalizeString(parsed.context);
  const taskTarget = normalizeString(parsed.task_target);
  const taskBoundary = collectTaskBoundaryDescriptions(parsed.task_boundary);
  const expectedDelivery = collectExpectedDelivery(parsed);

  if (issues.length || !expectedDelivery) {
    return {
      input: null,
      issues,
    };
  }

  return {
    input: {
      taskName,
      memberNickname,
      taskTarget,
      taskBoundary,
      expectedDelivery,
      deliveryDir: deliveryDir || projectDirectory(target),
      contextData,
    },
    issues: [],
  };
}

function buildExpectedDeliveryText(delivery: ExpectedDelivery): string {
  return `[${delivery.deliveryType}] ${delivery.deliveryDescription}`;
}

function buildTaskBoundaryText(boundaries: string[]): string {
  return boundaries
    .map((boundary, index) => `${index + 1}. ${boundary}`)
    .join('\n');
}

function buildCurrentUploadedFilesText(files: DelegatedUploadedFile[] | undefined, pathNote: string): string {
  if (!files?.length) {
    return '';
  }

  const fileTexts = files.map((file, index) => {
    const details = [
      `${index + 1}. 文件名：${file.name}`,
      `文件绝对路径："${file.absolutePath}" `,
    ];

    if (file.contentType) {
      details.push(`文件类型："${file.contentType}"`);
    }

    if (typeof file.size === 'number') {
      details.push(`文件大小："${file.size} bytes"`);
    }

    return details.join('；');
  });

  return `
# 当前用户上传的文件清单（不含历史上传）${pathNote}
\`\`\`
${fileTexts.join('\n')}
\`\`\`
`.trim();
}

function buildExecutorPlainTextPrompt(options: {
  taskInput: ParsedDelegateExecutorInput;
  currentUploadedFiles?: DelegatedUploadedFile[];
  runDir?: string;
  executionTarget?: ToolRuntimeContext['executionTarget'];
}): string {
  const { taskInput: input, currentUploadedFiles, runDir, executionTarget } = options;
  const pathNote = localPathNote(executionTarget);
  const currentUploadedFilesSection = buildCurrentUploadedFilesText(currentUploadedFiles, pathNote);
  const runDirSection = runDir
    ? `
    # 当前会话目录${pathNote}
      - \`${runDir}\`
    `
    : '';

  return `
## 当前任务信息
\`\`\`
- [任务名称]：
  ${input.taskName}
- [任务目标]:
  ${input.taskTarget}
- [任务边界]：
${buildTaskBoundaryText(input.taskBoundary)}
- [最终交付产物]：
${buildExpectedDeliveryText(input.expectedDelivery)}
\`\`\`
${runDirSection ? `\n${runDirSection}` : ''}
# 任务上下文（包含任务交接信息等内容）
\`\`\`
  ${input.contextData}
\`\`\`
${currentUploadedFilesSection ? `\n\n${currentUploadedFilesSection}` : ''}
  `.trim();
}

async function removeTemporaryPaths(temporaryPaths: string[]): Promise<void> {
  await Promise.all(
    temporaryPaths.map(async (temporaryPath) => {
      if (!temporaryPath || !path.isAbsolute(temporaryPath)) {
        return;
      }

      await rm(temporaryPath, {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }),
  );
}

function buildWarningsResultData(warnings: string[]): Record<string, unknown> {
  return warnings.length > 0
    ? { warnings }
    : {};
}

function buildExecutorMetadataResultData(
  payload: ExecutorStructuredPayload,
): Record<string, unknown> {
  return {
    ...buildWarningsResultData(payload.warnings),
  };
}

function buildExecutorFailureMessage(payload: ExecutorStructuredPayload): string {
  const summary = payload.summary.trim() || '无';
  const errors = payload.errors
    .map((error) => error.trim())
    .filter(Boolean)
    .join('\n\n') || '无';

  return `
# 执行摘要
\`\`\`
${summary}
\`\`\`

# 报错信息
\`\`\`
${errors}
\`\`\`
`;
}

function buildExecutorResultData(
  payload: ExecutorStructuredPayload,
): Record<string, unknown> {
  return {
    result: payload.result,
    ...buildExecutorMetadataResultData(payload),
  };
}

function resolveExecutorToolProgressName(toolName: string): string {
  return resolveExecutorToolProgressDisplayName(toolName);
}

function buildExecutorToolProgressText(options: {
  toolName: string;
  status: 'calling' | 'completed' | 'failed';
}): string {
  const toolDisplayName = resolveExecutorToolProgressName(options.toolName);

  if (options.status === 'calling') {
    return `正在调用${toolDisplayName}工具...`;
  }

  if (options.status === 'failed') {
    return `${toolDisplayName}工具返回错误，正在调整处理方式...`;
  }

  return `${toolDisplayName}工具完成，继续处理...`;
}

type NormalizedExecutorToolCall = OpenAI.Chat.ChatCompletionMessageFunctionToolCall;

function toToolCallText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (value == null) {
    return '';
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function normalizeExecutorToolCalls(rawToolCalls: unknown[]): {
  toolCalls: NormalizedExecutorToolCall[];
  prebuiltResults: Array<{ id: string; result: ToolResult }>;
} {
  const toolCalls: NormalizedExecutorToolCall[] = [];
  const prebuiltResults: Array<{ id: string; result: ToolResult }> = [];

  // tool_calls 碎片合并：同 id 相邻条目合并（function.arguments 字符串拼接）预处理，
//   作为非流式/历史消息路径防御层（流式路径已由 openai-client 三级索引解析合并）
  const mergedRawToolCalls: unknown[] = [];
  for (const rawToolCall of rawToolCalls) {
    const rawRecord = isRecord(rawToolCall) ? rawToolCall : {};
    const rawId = typeof rawRecord.id === 'string' ? rawRecord.id.trim() : '';
    const prevEntry = mergedRawToolCalls[mergedRawToolCalls.length - 1];
    const prevRecord = isRecord(prevEntry) ? prevEntry : {};
    const prevId = typeof prevRecord.id === 'string' ? prevRecord.id.trim() : '';
    const prevFunction = isRecord(prevRecord.function) ? prevRecord.function : {};
    const currentFunction = isRecord(rawRecord.function) ? rawRecord.function : {};
    if (
      rawId
      && rawId === prevId
      && typeof prevFunction.arguments === 'string'
      && typeof currentFunction.arguments === 'string'
    ) {
      mergedRawToolCalls[mergedRawToolCalls.length - 1] = {
        ...prevRecord,
        function: {
          ...prevFunction,
          arguments: prevFunction.arguments + currentFunction.arguments,
        },
      };
    } else {
      mergedRawToolCalls.push(rawToolCall);
    }
  }

  mergedRawToolCalls.forEach((rawToolCall, index) => {
    const rawRecord = isRecord(rawToolCall) ? rawToolCall : {};
    const rawFunction = isRecord(rawRecord.function) ? rawRecord.function : {};
    const rawId = typeof rawRecord.id === 'string' ? rawRecord.id.trim() : '';
    let id = rawId || `invalid_tool_call_${index + 1}`;
    const rawName = typeof rawFunction.name === 'string' ? rawFunction.name.trim() : '';
    const rawArguments = rawFunction.arguments;
    const argumentsText = toToolCallText(rawArguments);
    const issues: string[] = [];

    if (!rawId) {
      issues.push('tool_call.id 缺失');
    }
    if (!rawName) {
      issues.push('function.name 缺失');
    }
    if (typeof rawArguments !== 'string') {
      issues.push('function.arguments 必须是 JSON 字符串');
    }

    const toolName = rawName || EXECUTOR_INVALID_TOOL_CALL_NAME;

    toolCalls.push({
      id,
      type: 'function',
      function: {
        name: toolName,
        arguments: argumentsText,
      },
    });

    if (issues.length > 0) {
      prebuiltResults.push({
        id,
        result: buildToolResult({
          success: false,
          code: 'TOOL_CALL_INVALID',
          message: [
            `工具调用格式无效：${issues.join('；')}。`,
            '请根据错误信息修正工具名、参数 JSON 或执行方式后重试。',
          ].join('\n'),
          data: {
            tool_call_id: id,
            tool_name: toolName,
            arguments: argumentsText,
          },
        }),
      });
    }
  });

  return { toolCalls, prebuiltResults };
}

// ============================================================
// 核心：流式 LLM 调用（ExecutorAgent 使用，思考流式化）
// ============================================================

/**
 * 执行子智能体单轮补全（流式）。
 *
 * 流式化（delta 聚合器，调用方零感知）：
 * - 调用层从 nonStreamChat 整轮返回切换为 streamChat 流式调用；
 * - reasoning delta 经 options.onThinking 逐个透传（增量推送源，见 runDelegatedTask 内接线）；
 * - streamChat 内部已完成 delta 聚合（content 字符串累积 / tool_calls 按 index 合并 arguments 片段 /
 *   reasoning 字符串累积），此处仅将聚合后的 reasoning 以 reasoning_content 字段挂回 assistantMessage，
 *   输出与 nonStreamChat 返回的 message（服务端原样含 reasoning_content）结构等价——
 *   调用方（extractAssistantReasoning 思考提取 / normalizeExecutorToolCalls 工具调用 /
 *   buildRuntimeAssistantMessage 回填）对"流式或非流式"零感知。
 */
async function completeExecutorTurn(options: {
  assistantConfig: AssistantRuntimeConfig;
/** 任务级适配器实例（runDelegatedTask 创建/init/finally close） */
  adapter: ProtocolAdapter;
  messages: RuntimeMessage[];
  tools: Array<{
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  }>;
  signal?: AbortSignal;
  /** 流式思考增量回调：每收到一个 reasoning delta 触发一次（delta 粒度推送） */
  onThinking?: (delta: string) => void;
  /** 重试回调重置协议（可选）：经 init.hooks.onStreamRetry 承载（任务级注册一次） */
  onStreamRetry?: () => void;
}): Promise<{ assistantMessage: OpenAI.Chat.ChatCompletionMessage; content: string }> {
  // 模型调用接线：经 adapter.sendMessage——
  //   modelConfig（执行者三键）/tools/thinking（档位 getter 实时重读）并入 init；
  //   reasoning 类 chunk → onThinking 透传链（同源同频，仅 reasoningDelta 非空触发）；
  //   onStreamRetry 经 init.hooks 承载（复位链时序不变）；executor 链路无
  //   chunk 消费（content/end 信号不接线——事件源仅模型流事件）
  options.adapter.onChunk((adapterChunk) => {
    // reasoning 类且 delta 非空才透传（挂靠 reasoning 时 delta=''——end 信号
    // 跳过，"有值传没值空"语义保持）
    if (adapterChunk.type === 'reasoning' && !adapterChunk.end && adapterChunk.delta) {
      options.onThinking?.(adapterChunk.delta);
    }
  });
  const streamResult = await options.adapter.sendMessage(
    options.messages as unknown as Array<Record<string, unknown>>,
    { multimodal: false, signal: options.signal },
  );

  // 聚合收口：把聚合后的 reasoning 以 reasoning_content 挂回 assistantMessage
  //   （nonStreamChat 的 message 由服务端原样携带 reasoning_content；此处流式聚合后补挂同名字段，
  //    extractAssistantReasoning 读取 reasoning_content ?? reasoning 保持不变）
  const assistantMessage = streamResult.assistantMessage as unknown as OpenAI.Chat.ChatCompletionMessage & {
    reasoning_content?: string;
  };
  if (streamResult.reasoning) {
    assistantMessage.reasoning_content = streamResult.reasoning;
  }
  return { assistantMessage, content: streamResult.content };
}

// ============================================================
// 核心：runDelegatedTask - 执行委派任务
// ============================================================

/**
 * 本次 run 的六键配置快照（runMainAgent 的两个入口——chat:send 与
 * conversation-send-service——经 resolveConversationModelConfig 解析 runSettings 后构造，
 * 并沿 runMainAgent → runDelegatedTask 调用链透传）。运行期的思考档位/协议/压缩阈值/视觉
 * 总开关一律读本快照，禁止直读 configManager 全局：运行中他处切换方案不影响本次 run（快照
 * 语义）。六键全集与 PROFILE_CONFIG_KEYS 中的档位/协议/阈值键 + visionEnabled 对应。
 */
export interface RuntimeSettingsSnapshot {
  mainThinkingLevel: AppSettings['mainThinkingLevel'];
  mainModelProtocol: AppSettings['mainModelProtocol'];
  executorThinkingLevel: AppSettings['executorThinkingLevel'];
  executorModelProtocol: AppSettings['executorModelProtocol'];
  executorContextCompressionThreshold: AppSettings['executorContextCompressionThreshold'];
  visionEnabled: AppSettings['visionEnabled'];
}

export type RunDelegatedTaskOptions = {
  /** Assistant 运行时配置 */
  assistantConfig: AssistantRuntimeConfig;
  /**
   * 本次 run 的六键配置快照（runMainAgent 透传）：思考档位/协议/压缩阈值/视觉总开关
   * 运行期一律读快照，禁止直读 configManager 全局（运行中切换方案不影响本次 run）。
   */
  runtimeSettingsSnapshot: RuntimeSettingsSnapshot;
  /** 委派任务参数（来自 MainAgent 的 delegate_executor 工具调用） */
  rawArguments: string;
  /** 对话 ID */
  conversationId: string;
  /** 工具运行时上下文 */
  toolContext?: Partial<ToolRuntimeContext>;
  /** 当前上传文件 */
  currentUploadedFiles?: DelegatedUploadedFile[];
  /** 最终输出目录 */
  finalOutputDir?: string;
  /** 执行任务ID（用于SQLite事件写入） */
  taskId?: string;
  /** 中止信号 */
  signal?: AbortSignal;
  /** 思考回调 */
  onThinking?: (text: string, info?: { type: 'thinking' | 'tool-progress'; executorCallId?: string }) => void;
  /**
   * 重试回调重置协议（可选）：底层 streamChat 重试边界触发（onRetry → onStreamRetry），
   *   main-agent 委派闭包据此复位思考累积器到任务起点基线
   */
  onStreamRetry?: () => void;
  /**
   * 任务记录会话（双视图宿主）。
   * 存在时：runtimeMessages 初始化领养 recordSession.modelMessages（同一数组引用，
   * 真实内容视图与给大模型的上下文共享；executor 循环全部 push 作用在该数组上）。
   */
  recordSession?: ExecutorTaskRecordSession;
  /**
   * 轮收口回调（每轮 completeExecutorTurn 返回后触发，单点覆盖工具轮/最终输出轮/修复轮）。
   * 思考来源=executor 任务级 reasoning（extractAssistantReasoning 权威全文），
   * 与主智能体思考链（chat:thinking）零交集。
   */
  onTurnEnd?: (info: { reasoning: string; hasToolCalls: boolean }) => void;
  /**
    * 注意：onThinking / onToolCall / onToolResult 三回调均接入任务记录存储
    * （executor-task-record-store，经 runDelegatedTask 内 recordSession 接线）。
   * type 字段约定：
   *   - onThinking: 'thinking'（普通思考）或 'tool-progress'（buildExecutorToolProgressText 输出）
   *   - onToolCall: 固定 'tool-progress'（buildExecutorToolProgressText 输出）
   *   - onToolResult: 固定 'tool-progress'（buildExecutorToolProgressText 输出）
   *
   * callId 语义：onToolCall / onToolResult 第三/第四参数为子智能体工具的
   *   真实 callId（来自 LLM 返回的 toolCall.id），而非主智能体 delegate_executor 的 id。
   *   用于 main-agent.ts 在 onToolCall / onToolResult 回调中 emit 'executor:tool-progress'
   *   事件时携带真实 callId，前端可据此精确路由到子智能体的具体工具调用。
   */
  /** 工具调用回调 */
  onToolCall?: (toolName: string, args: string, callId: string) => void;
  /** 工具结果回调 */
  onToolResult?: (toolName: string, success: boolean, message: string, callId: string) => void;
};

export type RunDelegatedTaskResult = ToolResult & {
  /** 任务开始时间（本地时间，不带时区，格式 YYYY-MM-DD HH:mm:ss） */
  startAt?: string;
  /** 任务结束时间（本地时间，不带时区，格式 YYYY-MM-DD HH:mm:ss） */
  finishedAt?: string;
  /** 任务执行总秒数（整数秒，非负，最小 0） */
  durationSeconds?: number;
};

/**
 * 计算任务执行总秒数（整数秒）。
 * 基于字符串时间（YYYY-MM-DD HH:mm:ss，本地时间无时区）解析为 Date 后计算：
 * durationSeconds = Math.floor((finishedAt - startAt) / 1000)，且必须为非负整数（最小 0）。
 * 正常路径与失败路径统一复用本函数，保证算法一致。
 */
export function computeTaskDurationSeconds(startAt: string, finishedAt: string): number {
  const startMs = parseLocalDateTimeMs(startAt);
  const finishedMs = parseLocalDateTimeMs(finishedAt);
  if (Number.isNaN(startMs) || Number.isNaN(finishedMs)) {
    return 0;
  }
  return Math.max(0, Math.floor((finishedMs - startMs) / 1000));
}

function parseLocalDateTimeMs(dateTimeText: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(dateTimeText);
  if (!match) {
    return Number.NaN;
  }
  const [, year, month, day, hour, minute, second] = match;
  return new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  ).getTime();
}

/**
 * 任务输出时间附加：在任务输出（ToolResult）上统一附加 startAt / finishedAt。
 * 作为 runDelegatedTask 所有返回路径的统一出口，保证任何任务输出都携带开始/结束时间；
 * 时间来源为 formatCurrentDateTime()（本地时间，不带时区）。
 */
async function attachTaskOutputTimes(options: {
  result: ToolResult;
  log: ExecutorExecutionLog;
  finalOutputDir?: string;
  startAt: string;
}): Promise<RunDelegatedTaskResult> {
  const finishedAt = formatCurrentDateTime();
  const durationSeconds = computeTaskDurationSeconds(options.startAt, finishedAt);
  const timedResult: RunDelegatedTaskResult = {
    ...options.result,
    startAt: options.startAt,
    finishedAt,
    durationSeconds,
  };

  return attachExecutionLogPathToResult({
    result: timedResult,
    log: options.log,
    finalOutputDir: options.finalOutputDir,
  });
}

/**
 * 人员信息注入段（落在「# 角色定义」章节内部）：昵称恒注入；职业为空（NULL/空串/纯空白归一为空串）
 * 时仅省略职业这一行，不做任何兜底文案替换；昵称行与职业行各占独立一行，禁止合并到同一行。
 */
function buildMemberProfileSection(nickname: string, profession: string): string {
  const nicknameLine = `- 人员昵称：${nickname}`;
  return profession ? `${nicknameLine}\n- 职业：${profession}` : nicknameLine;
}

/** 技能章节：skillTags 非空才注入，正文只直接列出技能标签本身；为空数组时整段不注入（不编造默认技能名） */
function buildMemberSkillPrioritySection(skillTags: string[]): string {
  if (!skillTags.length) {
    return '';
  }

  return `
# 优先使用的【基础技能】清单(**特别注意【优先不代表仅能使用这些基础技能】，代表的是这些【基础技能】优先级相对其他【基础技能】高一级**)
\`\`\`
${skillTags.map((tag) => `- ${tag}`).join('\n')}
\`\`\`
`.trim();
}

/** 人员注入文本拆分结果：profileText 落在「# 角色定义」章节内部，skillSectionText 落在其后的独立章节 */
type MemberInjectionParts = {
  profileText: string;
  skillSectionText: string;
  roleType?: number | null;
  skillTags: string[];
};

/**
 * 人员与技能注入文本（数据来源唯一：db.getTeamMemberByNickname）。
 * - 昵称：必须注入项（memberNickname 非空即注入原文，任何分支都不省略）；
 * - 职业：可省略项（NULL/空串/纯空白时仅省略职业这一行）；
 * - 技能：条件注入项（skillTags 为空数组时整段不注入）；
 * - 查库异常：仅注入昵称，不报错、不中止任务（查无此人已在委派入参校验阶段直接判失败，不会进入本函数）。
 */
function buildMemberInjectionText(memberNickname: string): MemberInjectionParts {
  const nickname = normalizeString(memberNickname);
  if (!nickname) {
    return { profileText: '', skillSectionText: '', skillTags: [] };
  }

  let profession = '';
  let roleType: number | null | undefined;
  let skillTags: string[] = [];

  try {
    const member = getTeamMemberByNickname(nickname);
    roleType = member?.roleType;
    profession = normalizeString(member?.profession);
    skillTags = Array.isArray(member?.skillTags)
      ? member.skillTags.map((tag) => normalizeString(tag)).filter(Boolean)
      : [];
  } catch (error) {
    console.warn(`[executor-agent] 读取人员信息失败，仅注入昵称: ${ensureErrorMessage(error)}`);
  }

  return {
    roleType,
    profileText: buildMemberProfileSection(nickname, profession),
    skillSectionText: buildMemberSkillPrioritySection(skillTags),
    skillTags,
  };
}

export async function runDelegatedTask(
  options: RunDelegatedTaskOptions,
): Promise<RunDelegatedTaskResult> {
  // 任务开始时间（本地时间，不带时区）
  const taskStartedAt = formatCurrentDateTime();
// 任务级进程台账：一任务一份，纯内存；任务收敛时统一收网清理非挂起存活进程
  const jobList = createTaskJobList(options.taskId);

  // 解析委派任务输入
  const parseResult = parseDelegateExecutorInput(options.rawArguments, options.toolContext?.executionTarget);
  const executionLog = createExecutorExecutionLog({
    conversationId: options.conversationId,
    taskId: options.taskId,
    rawArguments: options.rawArguments,
    taskInput: parseResult.input,
    inputIssues: parseResult.issues,
  });

  // API 报错保留现场：runDelegatedTask 主体整体包裹 try/catch——
  //   任何 throw 路径（含 executor streamChat 抛出的 ModelApiAbortError）先经
  //   saveExecutionLogOnError 复用唯一写盘点生成 executor_messages.json 快照，并把绝对
  //   路径挂载到 error.executionLogPath 后原样 rethrow（仅包装不吞错，上抛语义不变）。
  try {
  if (!parseResult.input) {
    const message = buildDelegateExecutorInputIssueMessage(parseResult.issues);
    const failedResult = buildToolResult({
      success: false,
      code: ERR_DELEGATED_TASK_INVALID_INPUT,
      message,
    });
    executionLog.errors.push(message);

    return attachTaskOutputTimes({
      result: failedResult,
      log: executionLog,
      finalOutputDir: options.finalOutputDir,
      startAt: taskStartedAt,
    });
  }

  const parsedInput = parseResult.input;
  const deliveryDir = parsedInput.deliveryDir || resolveConversationOutputDir(options.conversationId);
  if (!parsedInput.deliveryDir) await mkdir(deliveryDir, { recursive: true });
  const deliveryType = parsedInput.expectedDelivery.deliveryType;

  // 人员与技能注入（member_nickname 缺失或为空白 → 两段注入文本均为空串：不注入、不报错、不改走失败路径）
  const memberInjection = buildMemberInjectionText(parsedInput.memberNickname);
  const roleTools = toolsForExecutor(memberInjection.roleType);
  const hasMcp = roleTools.length > 0;
  // 人员专属技能库注入：技能目录绝对路径（规则章节消费）+ 技能清单章节（系统提示词消费）；
  // 读取失败按空清单降级，绝不阻断委派任务（role-skills 层内部已 try/catch）。
  const memberRoleSkillsInjection = await buildExecutorSkillInventorySection(
    parsedInput.memberNickname,
    memberInjection.skillTags,
  );

  // 构建工具上下文
  const toolContext: Partial<ToolRuntimeContext> = {
    ...options.toolContext,
    conversationId: options.conversationId,
    signal: options.signal,
    jobList,
    // 人员专属技能库定位键：技能查询工具仅从上下文读取人员昵称，模型无法跨人员读取
    memberNickname: parsedInput.memberNickname,
    roleTools,
    // 最终输出目录：权威简报写入/读取工具据此定位 task_temp_* 目录与 report.md / report.id
    finalOutputDir: options.finalOutputDir,
  };

  // 获取工具定义
  // 复用 executor-registry.getExecutorOpenAITools() 从工具注册表（EXECUTOR_TOOLS）构建 OpenAI 工具声明。
  // 视觉识别总开关关闭时从全集排除视觉类工具 inspect_media（声明层过滤；执行层拦截见
  // executor-registry.executeToolCall）。
  // visionEnabled 改读本次 run 快照（原直读 configManager 全局，运行中他处切方案会实时改变工具集）
  const { executionTarget } = toolContext;
  const delegatedExecutorTools = getExecutorOpenAITools(
    options.runtimeSettingsSnapshot.visionEnabled
      ? undefined
      : getDefaultEnabledExecutorToolNames(hasMcp).filter((name) => name !== 'inspect_media'),
    executionTarget, hasMcp,
  );

// 构建消息
  const plainExecutorPrompt = buildExecutorPlainTextPrompt({
    taskInput: parsedInput,
    currentUploadedFiles: options.currentUploadedFiles,
    runDir: toolContext.runDir,
    executionTarget,
  });
  // 目录即建：构建系统提示词前确保会话目录 / 人员专属技能库真实存在，
  // 两处路径均为确定值并随后无条件注入提示词（不再以缺省或空白跳过）。
  const sessionDirectory = normalizeString(toolContext.runDir) || resolveConversationDir(options.conversationId);
  const memberSkillsDir = resolveMemberSkillsDir(parsedInput.memberNickname);
  await ensureExecutorSystemPromptDirectories({
    sessionDirectory,
    memberSkillsDir,
  });

  const initialMessages: RuntimeMessage[] = [
    {
      role: 'system',
      content: buildExecutorSystemPrompt({
        sessionDirectoryText: sessionDirectory,
        executionTarget,
        deliveryDir,
        // 人员专属技能库绝对路径 + 清单章节注入（扩展技能构建/维护规则章节与清单章节消费点）
        memberSkillsDirText: memberSkillsDir,
        memberRoleSkillsSectionText: memberRoleSkillsInjection.sectionText,
        currentPid: process.pid,
        memberProfileText: memberInjection.profileText,
        memberSkillSectionText: memberInjection.skillSectionText,
        mcpSection: mcpInventory(roleTools),
      }),
    },
    {
      role: 'user',
      content: plainExecutorPrompt,
    },
  ];
  // 领养语义：recordSession 存在时初始消息写入 session.modelMessages
  //   并领养该数组引用（真实内容视图与模型上下文同引用共享，零拷贝零漂移）；
  //   无 session 时回退局部数组（签名向后兼容）
  const runtimeMessages = options.recordSession
    ? options.recordSession.adoptMessages(initialMessages)
    : initialMessages;

  // 阈值只统计下标 2 起的增量。摘要读取完整历史，每次重建均从原任务书开始。
  const executorCompressionBase = {
    originalSystemMessage: initialMessages[0],
    originalUserContent: String(initialMessages[1]?.content ?? ''),
  };

  // ============================================================
// 多协议适配器（协议选择 + 探查降级）：每任务一实例（非常驻）——
  //   tools 传 delegatedExecutorTools 静态数组（L1285-1287 每任务局部构建，天然最新）；
  //   档位传 getter：getter 内改读本次 run 的六键快照（runSettings.executorThinkingLevel），
//   不再直读 configManager 全局——运行中他处切换方案不影响本次 run（快照语义）；
  //   复位链经 init.hooks.onStreamRetry 承载（重试边界时序不变）；
  //   协议选择：子智能体协议经本次 run 快照（runSettings.executorModelProtocol）
  //   注入（'cc'=Chat Completion，'responses'=Response API，默认 'cc'）——指定协议
  //   时仅构造并 init 对应适配器，init 失败即抛 ModelApiAbortError（禁止自动降级，用
  //   不了就换一个协议由用户自己换）；未指定时走原探查降级链：先 Responses（探
  //   {baseUrl}/responses）后 CC（探 {baseUrl}/chat/completions）两级 await init，任一
  //   成功即采用；两级均失败 = 请求大模型 API 完全失败——initAdapterWithFallback 抛
  //   ModelApiAbortError（携带两次探查失败原因）→ 本函数既有 catch saveExecutionLogOnError 后 rethrow →
  //   主链路委派失败消息化；warnCodingPlanMismatch 基于实际生效协议告警；
//   实例边界 = runDelegatedTask 一次调用，finally 内 close 释放。
  // ============================================================
  // stateful 内聚：宿主侧不再外放 stateful 接线——ResponsesAdapter 内部
  //   恒 stateful=true 起步，经首轮 store 回显验证自动判定端点是否支持 ID 续接（支持→缓存
  //   previous_response_id 续接增量；不支持→本实例自动禁用退全量重传防静默丢历史）。
  const adapterInitConfig: AdapterInitConfig = {
    api: {
      baseUrl: options.assistantConfig.executorModel.baseUrl,
      apiKey: options.assistantConfig.executorModel.apiKey,
      model: options.assistantConfig.executorModel.model,
    },
    thinkingLevel: () => options.runtimeSettingsSnapshot.executorThinkingLevel,
    systemMessage: String(initialMessages[0]?.content ?? ''),
    tools: delegatedExecutorTools as unknown as Array<Record<string, unknown>>,
    hooks: {
      // 重试复位：底层重试边界触发 → recordSession.resetThinkingDraft()
      onStreamRetry: () => options.onStreamRetry?.(),
    },
  };
  // 协议读本次 run 快照（原直读 configManager 全局）
  const adapterSetup = await initAdapterWithFallback(adapterInitConfig, options.runtimeSettingsSnapshot.executorModelProtocol);
  const adapter = adapterSetup.adapter;
  warnCodingPlanMismatch(adapterSetup.protocol, options.assistantConfig.executorModel.baseUrl);
// 适配器 insert 通道注册到记录会话（enqueueUserMessage 双写；
  //   消费侧 L576 职责已移交 adapter.sendMessage 排水——显示视图权威仍在 record 侧）
  if (options.recordSession) {
    options.recordSession.registerAdapterInsertSink((message) => adapter.insertMessage(message));
  }

  // 兜底：report_id 与最终输出目录 report.id 文件内容中的 ID 不一致时发送系统核验提示——
  //   归类为【系统核验提示】（不属于 buildExecutorUserTaskMessage 的【用户提示】类别）；
  //   优先经任务级交互消息通道（recordSession.enqueueSystemVerificationMessage：记录条目 + 适配器 insert 队列双写，
  //   安全点消费后进入执行子智能体模型上下文）；recordSession 缺省或拒收时直接经适配器 insert 通道入队。
  const sendFinalOutputReportIdMismatchSystemVerificationMessage = (): void => {
    const enqueueResult = options.recordSession?.enqueueSystemVerificationMessage(
      FINAL_OUTPUT_REPORT_ID_MISMATCH_SYSTEM_VERIFICATION_MESSAGE,
    );
    if (enqueueResult?.accepted) {
      return;
    }
    adapter.insertMessage({
      role: 'user',
      content: buildExecutorSystemVerificationMessage(FINAL_OUTPUT_REPORT_ID_MISMATCH_SYSTEM_VERIFICATION_MESSAGE),
    });
  };

  const executorCompression = createExecutorContextCompressionRunner({
    messages: runtimeMessages,
    adapter,
    finalOutputDir: options.finalOutputDir,
    signal: options.signal,
    readThreshold: () => options.runtimeSettingsSnapshot.executorContextCompressionThreshold,
    modelConfig: options.assistantConfig.executorModel,
    originalSystemMessage: executorCompressionBase.originalSystemMessage,
    originalUserContent: executorCompressionBase.originalUserContent,
    onNotice: (payload) => { options.recordSession?.appendContextCompressionNotice(payload); },
  });

  let structuredPayload: ExecutorStructuredPayload | null = null;
  const toolCallLogById = new Map<string, ExecutorExecutionLogToolCall>();

  // 工具调用循环
  while (true) {

    // 上轮工具均已结束。先更新任务日志和压缩上下文，再投递排队中的新提示。
    await executorCompression.step();

// 任务级交互消息·安全点二（工具批次结束/循环轮起点）：到达此点必经 Promise.all 汇聚
    //   （并发批次全部结束）+ 全部 role:'tool' 已 push 同步收口，或无工具轮回填
    //   continue；批次期间到达的排队消息在此注入（序位=数组末尾），本轮请求即携带——
    //   批次收口到本轮 create 之间无 await，注入必然生效。
    options.recordSession?.consumePendingUserMessages();
    const { assistantMessage, content: turnContent } = await completeExecutorTurn({
      assistantConfig: options.assistantConfig,
      adapter,
      messages: runtimeMessages,
      tools: delegatedExecutorTools,
      signal: options.signal,
      // 增量推送：reasoning delta 到达即推送（token 级轮内可见）。
      // 两条推送分支语义：
      //   - 分支2「reasoning 非空才推」→ delta 到达即推理非空的流式形态，逐 delta 推送 type='thinking'；
      //   - 分支1「reasoning 为空但 content 非空 → content 兜底充当 thinking」不启用：思考流仅推送真实 reasoning，content 不冒充 thinking。
      onThinking: (delta) => {
        options.onThinking?.(delta, { type: 'thinking' });
      },
      // 重试复位回调透传（runDelegatedTask 调用方注入）
      onStreamRetry: options.onStreamRetry,
    });

    const {
      toolCalls,
      prebuiltResults: invalidToolCallResults,
    } = normalizeExecutorToolCalls((assistantMessage.tool_calls ?? []) as unknown[]);
    const thinking = extractAssistantReasoning(assistantMessage).trim();
    const assistantContent = turnContent.trim();

// 单个 assistant message 处理顺序：① thinking → ② content → ③ tool_calls（三者可隶属
    //   同一 message seq）
    // ① thinking：既有 onTurnEnd 思考收口在前（reasoning=executor 任务级思考权威全文，
    //   轮界 seal 思考条目）
    options.onTurnEnd?.({ reasoning: thinking, hasToolCalls: toolCalls.length > 0 });

    // ② content：trim 为空 = 助手未回复，不动作；非空先抓取 ```json 围栏块并按既有
    //   parseExecutorStructuredPayload 标准判定（语义不放宽）：合格 = 该输出实际为最终输出 →
    //   停止执行任务（结构化落库于此完成；markTerminal/完成事件由本函数返回值经 main-agent
    //   委派闭包既有路径触发——完结链路复用，仅触发点前移至 content 处理点）
    if (assistantContent) {
      const parseResultPayload = await parseExecutorStructuredPayload({
        raw: assistantContent,
        deliveryType,
        finalOutputDir: options.finalOutputDir,
      });

      if (parseResultPayload.payload) {
        // 兜底：最终输出协议 JSON 解析之后，校验 JSON 中的 report_id 与最终输出目录 report.id 文件内容中的 ID 是否一致；
        //   一致 → 认定该输出为最终输出（正常结束任务）；
        //   不一致（含 report.id 不存在或不可读）→ 发送系统核验提示告知，不结束任务——继续循环，
        //   由执行子智能体检查并修复问题之后，重新执行最终输出。
        const reportIdConsistent = await isFinalOutputReportIdConsistent(
          options.finalOutputDir,
          parseResultPayload.payload.reportId,
        );
        if (reportIdConsistent) {
          structuredPayload = parseResultPayload.payload;
          setExecutionLogStructuredOutput(executionLog, {
            success: structuredPayload.success,
            summary: structuredPayload.summary,
            reportId: structuredPayload.reportId,
            result: structuredPayload.result,
            warnings: structuredPayload.warnings,
            errors: structuredPayload.errors,
          });
          break;
        }
        sendFinalOutputReportIdMismatchSystemVerificationMessage();
      }

      // 未命中最终输出判定 = 中间轮 content：以 assistantContent 原文（不剥任何标记、不做任何
      // 回复判定）直接落一条完成态（非 loading）条目写入记录存储，供前端一次性原样渲染（store
      // 内部幂等：冻结态 no-op、空正文不落条目），随后任务继续执行（不终止、不修复轮）
      options.recordSession?.sealAssistantReply(assistantContent);
    }

    // ③ tool_calls：无工具调用且 content 未构成最终输出（中间轮回复/未回复）→ 回填真实上下文后
    //   任务继续（不终止、不修复轮）
    if (toolCalls.length === 0) {
      runtimeMessages.push(
        buildRuntimeAssistantMessage({
          content: assistantContent,
          reasoning: thinking,
        }) as RuntimeMessage,
      );
      continue;
    }

    // 执行工具调用
    runtimeMessages.push(
      buildRuntimeAssistantMessage({
// 原文回填：content 原样进入后续模型上下文（不剥任何标记）；模型对已回复内容的记忆不受影响
        content: assistantContent,
        reasoning: thinking,
        toolCalls,
      }) as RuntimeMessage,
    );

    const threads: Promise<{ id: string; result: ToolResult }>[] = [];
    const invalidToolCallResultById = new Map(
      invalidToolCallResults.map((item) => [item.id, item]),
    );

    // 同批多条日志按模型调用顺序追加，避免更正记录先于原记录落盘。其他工具仍可并发。
    let lastLogWrite: Promise<unknown> | undefined;
    for (const toolCall of toolCalls) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error(ERR_ABORTED);
      }

      options.onThinking?.(buildExecutorToolProgressText({
        toolName: toolCall.function.name,
        status: 'calling',
      }), { type: 'tool-progress' });

      options.onToolCall?.(toolCall.function.name, toolCall.function.arguments, toolCall.id);

      const logToolCall = appendExecutionLogToolCall(executionLog, {
        callId: toolCall.id,
        name: toolCall.function.name,
        arguments: toolCall.function.arguments,
      });
      toolCallLogById.set(toolCall.id, logToolCall);

      const invalidToolCallResult = invalidToolCallResultById.get(toolCall.id);
      if (invalidToolCallResult) {
        threads.push(Promise.resolve(invalidToolCallResult));
        continue;
      }

      const execute = () => executeToolCall(
        toolCall.function.name,
        toolCall.function.arguments,
        toolCall.id,
        toolContext,
      );
      const isLogWrite = toolCall.function.name === 'write_task_log';
      const executionThread = isLogWrite && lastLogWrite ? lastLogWrite.then(execute) : execute();
      if (isLogWrite) lastLogWrite = executionThread;
      threads.push(executionThread);
    }

    const toolCallResults = await Promise.all(threads);

    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error(ERR_ABORTED);
    }

    for (const toolCallResult of toolCallResults) {
      const execution = toolCallResult.result;
      const toolCallId = toolCallResult.id;
      const findToolCallEntity = toolCalls.find((x) => x.id === toolCallId);
      if (!findToolCallEntity) {
        continue;
      }

      options.onThinking?.(buildExecutorToolProgressText({
        toolName: findToolCallEntity.function.name,
        status: execution.success ? 'completed' : 'failed',
      }), { type: 'tool-progress' });

      options.onToolResult?.(
        findToolCallEntity.function.name,
        execution.success,
        execution.message,
        findToolCallEntity.id,
      );

      const logToolCall = toolCallLogById.get(findToolCallEntity.id);
      completeExecutionLogToolCall(logToolCall, execution);
      const logAppended = execution.success && findToolCallEntity.function.name === 'write_task_log';
      if (!execution.success) {
        executionLog.errors.push(execution.message);
      } else if (logAppended) {
        executorCompression.markTaskLogChanged();
      }

      // 日志正文已在调用参数和任务日志中。仅精简模型回执，执行记录保留完整结果。
      runtimeMessages.push({
        role: 'tool',
        tool_call_id: findToolCallEntity.id,
        content: stringifyToolResult(logAppended ? { ...execution, data: undefined } : execution),
      });
    }
  }

  // 构建最终结果（循环唯一 break 点即最终输出判定命中处，structuredPayload 必已赋值非空）

  try {
    const metadataResultData = buildExecutorMetadataResultData(structuredPayload);
    let resultData: Record<string, unknown> | undefined =
      Object.keys(metadataResultData).length > 0 ? metadataResultData : undefined;

    if (structuredPayload.success) {
      // 交付类型收敛为唯一「权威简报」：结果数据不再做文件复制与 URL 注入，直接按载荷产出
      resultData = buildExecutorResultData(structuredPayload);
    }

    const finalResult = buildToolResult({
      success: structuredPayload.success,
      code: structuredPayload.success
        ? 'DELEGATED_TASK_COMPLETED'
        : 'DELEGATED_TASK_FAILED',
      message: structuredPayload.success
        ? structuredPayload.summary
        : buildExecutorFailureMessage(structuredPayload),
      data: resultData,
    });

    return attachTaskOutputTimes({
      result: finalResult,
      log: executionLog,
      finalOutputDir: options.finalOutputDir,
      startAt: taskStartedAt,
    });
  } finally {
// 适配器实例随任务结束释放（幂等）——
    //   insert 排队残留上报后清空、回调注册表注销；任务失败统一消息化路径（不上抛）
    //   与 apiErrorHit 现场保留豁免均不因 close 受影响
    adapter.close();
    await removeTemporaryPaths(structuredPayload.temporaryPaths);
  }
  } catch (error) {
// API 报错保留现场：写盘失败（saveExecutionLogOnError 返回
    //   undefined）时不挂载路径，错误原样上抛——失败结果 data 保持空对象，降级安全。
    const executionLogPathOnError = await saveExecutionLogOnError({
      log: executionLog,
      finalOutputDir: options.finalOutputDir,
      errorMessage: ensureErrorMessage(error),
    });
    if (executionLogPathOnError) {
      (error as Error & { executionLogPath?: string }).executionLogPath = executionLogPathOnError;
    }
    throw error;
  } finally {
// 任务级进程台账收网：任务收敛统一清理「running 且非挂起」的存活进程；收网自身永不抛错
    await reapTaskJobList(jobList);
  }
}

/* ============================================================
 * 任务日志工具（write_task_log）
 * ============================================================ */

/**
 * write_task_log：写入任务日志。
 * - 每次调用向最终输出目录下的 task_log.jsonl 追加恰好一行 JSON 记录（纯追加，永不覆盖）；
 * - 入参恰好四个：progress（任务进度 0~100）、log_type（日志类型：错误/警告/信息）、
 *   content（日志内容）、severity（关键程度：最小 3 最大 10）；
 * - 每行记录字段（键序固定）：time / progress / log_type / content / severity；
 * - 文件编码 UTF-8，每行以 \n 结尾。
 */
export async function writeTaskLog(
  input: unknown,
  context: ToolRuntimeContext,
): Promise<ToolResult> {
  const record = isRecord(input) ? input : {};
  const rawProgress = record['progress'];
  const logType = normalizeString(record['log_type']);
  const content = typeof record['content'] === 'string' ? record['content'] : '';
  const rawSeverity = record['severity'];
  const finalOutputDir = normalizeString(context?.finalOutputDir);

  if (typeof rawProgress !== 'number' || !Number.isFinite(rawProgress) || rawProgress < 0 || rawProgress > 100) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_INVALID_PROGRESS',
      message: `progress 必须为 0~100 的数值，当前值 ${formatParamCurrentValue(record['progress'])}`,
    });
  }

  if (!TASK_LOG_TYPE_VALUES.includes(logType)) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_INVALID_LOG_TYPE',
      message: `log_type 必须为 错误 / 警告 / 信息 之一，当前值 ${formatParamCurrentValue(record['log_type'])}`,
    });
  }

  if (!content.trim()) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_EMPTY_CONTENT',
      message: `content 必须为非空字符串，当前值 ${formatParamCurrentValue(record['content'])}`,
    });
  }

  if (typeof rawSeverity !== 'number' || !Number.isInteger(rawSeverity) || rawSeverity < 3 || rawSeverity > 10) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_INVALID_SEVERITY',
      message: `severity 必须为 3~10 的整数，当前值 ${formatParamCurrentValue(record['severity'])}`,
    });
  }

  if (!finalOutputDir) {
    return buildToolResult({
      success: false,
      code: 'WRITE_TASK_LOG_FINAL_OUTPUT_DIR_MISSING',
      message: '当前工具上下文缺少 finalOutputDir，无法定位最终输出目录',
    });
  }

  const logPath = path.resolve(finalOutputDir, TASK_LOG_FILENAME);
  const row = {
    time: formatCurrentDateTime(),
    progress: rawProgress,
    log_type: logType,
    content,
    severity: rawSeverity,
  };
  await mkdir(finalOutputDir, { recursive: true });
  await appendFile(logPath, `${JSON.stringify(row)}\n`, 'utf8');

  return buildToolResult({
    success: true,
    code: 'WRITE_TASK_LOG_APPENDED',
    message: `已向任务日志追加 1 行：${logPath}`,
    data: {
      task_log_path: logPath,
      progress: rawProgress,
      log_type: logType,
      content,
      severity: rawSeverity,
    },
  });
}

/* ============================================================
 * 权威简报工具（authoritative_brief_write / authoritative_brief_read）
 * ============================================================ */

/** 章节 JSON 文件结构（落盘结构逐字一致：{"title":…,"content_list":[…]}） */
type AuthoritativeBriefChapter = {
  title: string;
  content_list: string[];
};

/** task_temp 目录名前缀：task_temp_{时间戳到秒} */
const AUTHORITATIVE_BRIEF_TASK_TEMP_PREFIX = 'task_temp_';

/** 最终输出目录下的核验产物文件名 */
const AUTHORITATIVE_BRIEF_REPORT_MD_FILENAME = 'report.md';
const AUTHORITATIVE_BRIEF_REPORT_ID_FILENAME = 'report.id';

/** 读取工具统一附加的 message 文案 */
const AUTHORITATIVE_BRIEF_READ_MESSAGE = 'report.md若核验存在问题可直接在文件上修改';

/** 同一任务会话（同一最终输出目录）内 task_temp 目录复用登记：finalOutputDir → task_temp 目录绝对路径 */
const authoritativeBriefTaskTempDirByFinalOutputDir = new Map<string, string>();

/** 生成 task_temp 目录路径：task_temp_{时间戳到秒}（秒级 Unix 时间戳） */
function buildAuthoritativeBriefTaskTempDirPath(finalOutputDir: string): string {
  return path.join(
    finalOutputDir,
    `${AUTHORITATIVE_BRIEF_TASK_TEMP_PREFIX}${Math.floor(Date.now() / 1000)}`,
  );
}

/** 判断目标路径是否存在 */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** 取得（必要时创建）当前任务会话的 task_temp 目录：同一 finalOutputDir 内首次调用创建、后续调用复用 */
async function ensureAuthoritativeBriefTaskTempDir(finalOutputDir: string): Promise<string> {
  const recorded = authoritativeBriefTaskTempDirByFinalOutputDir.get(finalOutputDir);
  if (recorded) {
    return recorded;
  }
  const taskTempDir = buildAuthoritativeBriefTaskTempDirPath(finalOutputDir);
  await mkdir(taskTempDir, { recursive: true });
  authoritativeBriefTaskTempDirByFinalOutputDir.set(finalOutputDir, taskTempDir);
  return taskTempDir;
}

/** 解析当前任务会话的 task_temp 目录：优先取复用登记值；无登记时回扫最终输出目录内 task_temp_* 目录（取字典序最大者） */
async function resolveAuthoritativeBriefTaskTempDir(finalOutputDir: string): Promise<string | null> {
  const recorded = authoritativeBriefTaskTempDirByFinalOutputDir.get(finalOutputDir);
  if (recorded && (await pathExists(recorded))) {
    return recorded;
  }
  const entries = await readdir(finalOutputDir, { withFileTypes: true }).catch(() => []);
  const taskTempDirNames = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(AUTHORITATIVE_BRIEF_TASK_TEMP_PREFIX))
    .map((entry) => entry.name)
    .sort();
  if (taskTempDirNames.length === 0) {
    return null;
  }
  return path.join(finalOutputDir, taskTempDirNames[taskTempDirNames.length - 1]);
}

/** 列出 task_temp 目录下的章节 JSON 文件名（按文件名升序＝毫秒时间戳升序） */
async function listAuthoritativeBriefChapterFileNames(taskTempDir: string): Promise<string[]> {
  const entries = await readdir(taskTempDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
}

/** 读取单个章节 JSON 文件；文件不可解析或结构不符时返回 null */
async function readAuthoritativeBriefChapterFile(
  filePath: string,
): Promise<AuthoritativeBriefChapter | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const title = typeof parsed['title'] === 'string' ? parsed['title'] : '';
    const rawContentList = parsed['content_list'];
    const contentList = Array.isArray(rawContentList)
      ? rawContentList.filter((item): item is string => typeof item === 'string')
      : [];
    return { title, content_list: contentList };
  } catch {
    return null;
  }
}

/** 单个章节 JSON → Markdown 章节（## 标题 + content_list 逐条段落） */
function buildAuthoritativeBriefChapterMarkdown(chapter: AuthoritativeBriefChapter): string {
  const contentText = chapter.content_list.join('\n\n');
  return contentText ? `## ${chapter.title}\n\n${contentText}` : `## ${chapter.title}`;
}

/** 生成下一个毫秒时间戳文件名（{毫秒时间戳}.json；同毫秒撞名时顺延 1 毫秒直到可用） */
async function nextAuthoritativeBriefChapterFileName(taskTempDir: string): Promise<string> {
  let timestampMs = Date.now();
  while (await pathExists(path.join(taskTempDir, `${timestampMs}.json`))) {
    timestampMs += 1;
  }
  return `${timestampMs}.json`;
}

/**
 * authoritative_brief_write：按章节写入权威简报数据。
 * - 调用时在最终输出目录下建立 task_temp_{时间戳到秒} 目录（同一任务会话内复用同一目录）；
 * - 每个章节一个 JSON 文件，文件名使用毫秒级时间戳（不得以章节名作文件名）；
 * - 章节名不同则新建 JSON 文件；章节名相同则向既有 JSON 文件的 content_list 追加该章节内容。
 */
export async function authoritativeBriefWrite(
  input: unknown,
  context: ToolRuntimeContext,
): Promise<ToolResult> {
  const record = isRecord(input) ? input : {};
  const chapterTitle = normalizeString(record['chapter_title']);
  const chapterContent = typeof record['chapter_content'] === 'string' ? record['chapter_content'] : '';
  const finalOutputDir = normalizeString(context?.finalOutputDir);

  if (!chapterTitle) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_EMPTY_CHAPTER_TITLE',
      message: `chapter_title 必须为非空字符串，当前值 ${formatParamCurrentValue(record['chapter_title'])}`,
    });
  }

  if (!chapterContent.trim()) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_EMPTY_CHAPTER_CONTENT',
      message: `chapter_content 必须为非空字符串，当前值 ${formatParamCurrentValue(record['chapter_content'])}`,
    });
  }

  if (!finalOutputDir) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_FINAL_OUTPUT_DIR_MISSING',
      message: '当前工具上下文缺少 finalOutputDir，无法定位最终输出目录',
    });
  }

  const taskTempDir = await ensureAuthoritativeBriefTaskTempDir(finalOutputDir);
  const chapterFileNames = await listAuthoritativeBriefChapterFileNames(taskTempDir);

  for (const fileName of chapterFileNames) {
    const filePath = path.join(taskTempDir, fileName);
    const existing = await readAuthoritativeBriefChapterFile(filePath);
    if (!existing || existing.title !== chapterTitle) {
      continue;
    }
    const nextContentList = [...existing.content_list, chapterContent];
    await writeFile(
      filePath,
      JSON.stringify({ title: chapterTitle, content_list: nextContentList }),
      'utf8',
    );

    return buildToolResult({
      success: true,
      code: 'AUTHORITATIVE_BRIEF_CHAPTER_APPENDED',
      message: `章节「${chapterTitle}」已存在，章节内容已追加到既有 JSON 文件的 content_list（累计 ${nextContentList.length} 项）`,
      data: {
        chapter_title: chapterTitle,
        chapter_file: filePath,
        content_list_length: nextContentList.length,
        created: false,
      },
    });
  }

  const fileName = await nextAuthoritativeBriefChapterFileName(taskTempDir);
  const filePath = path.join(taskTempDir, fileName);
  await writeFile(
    filePath,
    JSON.stringify({ title: chapterTitle, content_list: [chapterContent] }),
    'utf8',
  );

  return buildToolResult({
    success: true,
    code: 'AUTHORITATIVE_BRIEF_CHAPTER_CREATED',
    message: `已新建章节「${chapterTitle}」的 JSON 文件（content_list 1 项）`,
    data: {
      chapter_title: chapterTitle,
      chapter_file: filePath,
      content_list_length: 1,
      created: true,
    },
  });
}

/**
 * authoritative_brief_read：读取 task_temp_{时间戳到秒} 目录下全部 JSON（按文件名升序）组装 Markdown 章节，
 * 追加写入最终输出目录的 report.md（不存在则新建），生成 GUID 写入 report.id（不存在则新建）；
 * 以两个字段输出（组装后的 Markdown 内容、GUID），并附加 report.md 绝对路径与 message，不做截断等任何其他处理；
 * 完成后删除 task_temp 目录。重复调用（report.md 与 report.id 已存在）时直接读取这两个文件返回，不做其他事。
 */
export async function authoritativeBriefRead(
  _input: unknown,
  context: ToolRuntimeContext,
): Promise<ToolResult> {
  const finalOutputDir = normalizeString(context?.finalOutputDir);

  if (!finalOutputDir) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_READ_FINAL_OUTPUT_DIR_MISSING',
      message: '当前工具上下文缺少 finalOutputDir，无法定位最终输出目录',
    });
  }

  const reportMdPath = path.resolve(finalOutputDir, AUTHORITATIVE_BRIEF_REPORT_MD_FILENAME);
  const reportIdPath = path.resolve(finalOutputDir, AUTHORITATIVE_BRIEF_REPORT_ID_FILENAME);

  // 重复调用：report.md 与 report.id 均已存在 → 直接读取这两个文件输出，不做其他事
  if ((await pathExists(reportMdPath)) && (await pathExists(reportIdPath))) {
    const markdownContent = await readFile(reportMdPath, 'utf8');
    const guid = await readFile(reportIdPath, 'utf8');
    return buildToolResult({
      success: true,
      code: 'AUTHORITATIVE_BRIEF_READ_SUCCESS',
      message: AUTHORITATIVE_BRIEF_READ_MESSAGE,
      data: {
        markdown_content: markdownContent,
        guid,
        report_md_path: reportMdPath,
      },
    });
  }

  const taskTempDir = await resolveAuthoritativeBriefTaskTempDir(finalOutputDir);
  if (!taskTempDir) {
    return buildToolResult({
      success: false,
      code: 'AUTHORITATIVE_BRIEF_READ_TASK_TEMP_DIR_NOT_FOUND',
      message: `未在最终输出目录找到 task_temp 目录，无法核验：${finalOutputDir}`,
    });
  }

  const chapterFileNames = await listAuthoritativeBriefChapterFileNames(taskTempDir);
  const chapterBlocks: string[] = [];
  for (const fileName of chapterFileNames) {
    const chapter = await readAuthoritativeBriefChapterFile(path.join(taskTempDir, fileName));
    if (!chapter) {
      continue;
    }
    chapterBlocks.push(buildAuthoritativeBriefChapterMarkdown(chapter));
  }
  const brief = chapterBlocks.length > 0 ? `${chapterBlocks.join('\n\n')}\n` : '';
  const markdownContent = context.executionTarget?.kind === 'ssh' && context.conversationId
    ? await deliverBriefDiff(brief, resolveConversationOutputDir(context.conversationId)) : brief;

  await appendFile(reportMdPath, markdownContent, 'utf8');

  const guid = randomUUID();
  await writeFile(reportIdPath, guid, 'utf8');

  await rm(taskTempDir, { recursive: true, force: true });
  authoritativeBriefTaskTempDirByFinalOutputDir.delete(finalOutputDir);

  return buildToolResult({
    success: true,
    code: 'AUTHORITATIVE_BRIEF_READ_SUCCESS',
    message: AUTHORITATIVE_BRIEF_READ_MESSAGE,
    data: {
      markdown_content: markdownContent,
      guid,
      report_md_path: reportMdPath,
    },
  });
}

/* ============================================================
 * 最终输出 report_id 一致性兜底
 * ============================================================ */

/** 兜底系统核验提示文案：最终输出协议 JSON 中的 report_id 与最终输出目录 report.id 文件内容中的 ID 不一致时发送 */
const FINAL_OUTPUT_REPORT_ID_MISMATCH_SYSTEM_VERIFICATION_MESSAGE = 'ID 不一致，需检查并修复问题之后，重新执行最终输出';

/**
 * 最终输出 report_id 一致性兜底校验：
 * 比较最终输出协议 JSON 中的 report_id 与最终输出目录中 report.id 文件内容中的 ID（两侧 trim 后比较）。
 * - 未提供 finalOutputDir（无最终输出目录）：无文件可比，不触发兜底（返回 true）；
 * - report.id 文件不存在或不可读取：无法确认一致，按不一致处理（返回 false）；
 * - 两侧一致返回 true，不一致返回 false。
 */
async function isFinalOutputReportIdConsistent(
  finalOutputDir: string | undefined,
  reportId: string,
): Promise<boolean> {
  if (!finalOutputDir) {
    return true;
  }
  try {
    const reportIdContent = await readFile(
      path.resolve(finalOutputDir, AUTHORITATIVE_BRIEF_REPORT_ID_FILENAME),
      'utf8',
    );
    return reportId.trim() === reportIdContent.trim();
  } catch {
    return false;
  }
}
