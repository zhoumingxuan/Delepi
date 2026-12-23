/**
 * 主智能体核心模块
 *
 * 职责：
 * 1. 接收用户消息、构建消息上下文
 * 2. 流式调用 LLM（streamChat）
 * 3. 检测 tool_calls → delegate_executor → 委派给 ExecutorAgent
 * 4. 接收 runDelegatedTask 执行结果（内存返回值）→ 整合到消息历史
 * 5. 触发上下文压缩（64KB 阈值）
 * 6. 通过 EventBus 发射 MainAgent 事件（thinking/chunk/tool-call/tool-result/done/error）
 *
 * 事件流：MainAgent 事件 → EventBus → IPC → 前端
 */

import OpenAI from 'openai';
import { v4 as uuidv4 } from 'uuid';
import { mkdir } from 'node:fs/promises';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { app } from '../task-server/desktop';
import { streamChat, type ModelConfig } from '../llm/openai-client';
import { isWatchRuntimeRunning, type WatchCommandContext } from '../watch/watch-runtime-flag';
import { ASK_USER_TOOL_NAME, askMainUser, selectMainQuestion } from './ask-user';
import { initAdapterWithFallback, warnCodingPlanMismatch } from '../llm/adapters/adapter-factory';
import type { ProtocolAdapter, AdapterInitConfig } from '../llm/adapters/protocol-adapter';
import { isModelApiAbortError } from '../llm/model-retry';
import {
  buildMainAgentTextContent,
  buildMainAgentUserContent,
  buildUserMessageContentParts,
  isImageContentType,
} from './main-agent-message-content';
import { contentPartsToText } from '../../utils/chat-content';
import { formatCurrentDateTime } from '../../utils/helper';
import type { ExecutionTarget } from '../../../shared/project-ssh';
import { buildMainSystemPrompt, buildMainTools, MAIN_TOOLS, MAIN_SEND_EMAIL_TOOL_NAME } from './prompt';
import {
  executeMemoryTool,
  MAIN_MEMORY_DELETE_TOOL_NAME,
  MAIN_MEMORY_QUERY_TOOL_NAME,
  MAIN_MEMORY_RECORD_TOOL_NAME,
} from '../../tools/memory-tools';
import { getLatestCompletedContextCompression, runContextCompressionIfNeeded } from './context-compression-task';
import { generateConversationTitle, truncateConversationTitle } from './title-generation';
import { runDelegatedTask, parseDelegateExecutorInput, computeTaskDurationSeconds, type RuntimeSettingsSnapshot } from '../executor-agent/executor-agent';
import { expandDelegationRecord, mergeDelegation, splitDelegation, type DelegationCall, type ToolPayload } from './delegate-batch';
import { buildToolResult, stringifyToolResult, type ToolResult } from '../../tools/result';
import { executeSendEmailTool } from '../../tools/send-email';
import { ensureErrorMessage } from '../../utils';
import type { AssistantRuntimeConfig } from '../executor-agent/assistant-config';
import { eventBus, type ExecutorAgentEvents } from '../event-bus/event-bus';
import {
  getConversationById,
  getNextMessageSeq,
  insertMessage,
  insertMessages,
  listStoredMessages,
  type StoredMessageRecord,
  touchConversation,
  updateConversationTitle,
  updateConversationTitleIfUnchanged,
} from '../../db';
import {
  resolveConversationDir,
  resolveStoragePath,
  resolveTaskWorkspaceDir,
} from '../../utils/storage-paths';
import type { ChatAttachment, ChatContentPart } from '@shared/types/chat';
import { runningAssistantMessages } from './running-assistant-message-map';
import {
  setRunningAssistantMessage,
  updateRunningAssistantMessage,
  getRunningAssistantMessage,
  deleteRunningAssistantMessage,
  registerRunningToolPlaceholder,
  clearRunningToolPlaceholders,
} from './running-assistant-message-map';
import {
  beginExecutorTaskRecord,
  registerTaskStopController,
  unregisterTaskStopController,
} from '../executor-agent/executor-task-record-store';
import {
  MAX_CONVERSATION_TITLE_LENGTH,
  DELEGATE_ARGUMENTS_RETRY_LIMIT,
  ERR_ABORTED,
  MAIN_AGENT_CHUNK_EVENT,
  MAIN_AGENT_THINKING_EVENT,
  MAIN_AGENT_TOOL_CALL_EVENT,
  MAIN_AGENT_TOOL_RESULT_EVENT,
  MAIN_AGENT_ERROR_EVENT,
  MAIN_AGENT_DONE_EVENT,
  MAIN_AGENT_TITLE_EVENT,
  ASSISTANT_MESSAGE_STARTED_EVENT,
  ASSISTANT_MESSAGE_DONE_EVENT,
  TOOL_MESSAGE_CREATED_EVENT,
  TOOL_BATCH_COMPLETED_EVENT,
  USER_MESSAGE_CREATED_EVENT,
} from '../../constants';

// ============================================================
// 标题生成独立取消注册表（自定义标题安全关闭）
// - titleAbortRegistry：conversationId → 在途标题生成的独立 AbortController
// - conv:rename 经 abortTitleGeneration 单独取消在途标题生成（不影响会话运行）
// - 会话 signal abort 时同步连带取消标题（双信号源，保持"中止会话即中止标题"现状语义）
// ============================================================

const titleAbortRegistry = new Map<string, AbortController>();

/**
 * 安全关闭指定会话在途的标题生成（conv:rename 第①步）
 * @returns 是否存在并已取消的在途标题生成
 */
export function abortTitleGeneration(conversationId: string): boolean {
  const controller = titleAbortRegistry.get(conversationId);
  if (!controller) {
    return false;
  }
  controller.abort();
  titleAbortRegistry.delete(conversationId);
  return true;
}

// ============================================================
// 类型定义
// ============================================================

export interface MainAgentOptions {
  executionTarget?: ExecutionTarget;
  /** 对话 ID */
  conversationId: string;
  /** 用户消息内容 */
  userMessage: string;
  /** 模型配置 */
  modelConfig: ModelConfig;
  /** Assistant 运行时配置 */
  assistantConfig: AssistantRuntimeConfig;
  /** 视觉模型配置（传递给 inspect-media 工具） */
  visionModelConfig: ModelConfig;
  /** 中止信号 */
  signal?: AbortSignal;
  /** 前端本地 assistant 占位消息 ID，首段 assistant 复用它以避免重复气泡 */
  assistantMessageId?: string;
  /** 当前用户消息携带的上传文件 */
  uploadedFiles?: ChatAttachment[];
  /** 是否启用多模态 */
  mainAgentMultimodalEnabled?: boolean;
  /**
   * 本次 run 的六键配置快照（入口构造：chat:send 与
   * conversation-send-service 经 resolveConversationModelConfig 解析 runSettings 后传入）。
   * main-agent/executor-agent 运行期的思考档位/协议/压缩阈值/视觉总开关一律读本快照，
 * 禁止直读 configManager 全局——运行中他处切换方案不影响本次 run（快照语义）。
   * 必填：两个调用入口均已同步补齐（漏传会在 typecheck 暴露）。
   */
  runtimeSettingsSnapshot: RuntimeSettingsSnapshot;
  /**
   * 本次 run 的值守指令上下文（run 实例私有对象）：值守注入链路（conversation-send-service）
   * 在会话闸门获取成功后传入；send_email 分支经 ToolRuntimeContext.watchCommandContext
   * 透传给执行体做 In-Reply-To/X-Delepi-Command-Id 补全与回执观测标记。
   * 本地 chat:send 路径恒为 undefined（无指令上下文，行为不变）。
   */
  watchCommandContext?: WatchCommandContext;
}

export interface MainAgentResult {
  /** 对话 ID */
  conversationId: string;
  /** 最终消息内容 */
  content: string;
  /** 消息 ID */
  messageId: string;
  /** 耗时（毫秒） */
  durationMs: number;
}


// ============================================================
// Assistant 消息 segments 分段结构
//   - reasoning：推理段（累积在 onThinking 回调中）
//   - tool_call：工具调用段（含 toolCallId 字段，索引 toolCalls 数组条目）
//   命名类型便于在 onThinking / insertMessage 中复用。
// ============================================================
type AssistantMessageSegment =
  | { id: string; type: 'reasoning'; text: string }
  | { id: string; type: 'tool_call'; toolCallId: string };


// ============================================================
// 内部工具函数
// ============================================================

/**
 * 构建主智能体完整消息数组
 * 顺序：system → 压缩背景信息 → 未压缩历史 → 消息边界说明 → 当前用户消息
 */
async function buildMainAgentMessages(options: {
  systemPrompt: string;
  contextCompression: { id: string; maxMessageSeq: number; contextText: string } | null;
  historyMessages: StoredMessageRecord[];
  currentSeq: number;
  multimodalEnabled: boolean;
}): Promise<OpenAI.Chat.ChatCompletionMessageParam[]> {
  const {
    systemPrompt,
    contextCompression,
    historyMessages,
    currentSeq,
    multimodalEnabled,
  } = options;
  const multimodalConfig = { multimodalEnabled };
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    {
      role: 'system',
      content: buildMainAgentTextContent(systemPrompt, multimodalConfig),
    },
  ];

  // 如果有压缩上下文，先添加背景信息（替代原 historyMessages 中的对应部分）
  if (contextCompression) {
    messages.push({
      role: 'user',
      content: buildMainAgentTextContent(
        [
          '# 背景信息',
          `下面是已压缩的历史聊天内容，消息序号范围：1~${contextCompression.maxMessageSeq}。`,
          contextCompression.contextText,
        ].join('\n\n'),
        multimodalConfig,
      ),
    });
  }

  // 添加未压缩的历史消息（已压缩的消息在 historyMessages 中已通过 seq 过滤）
  const currentUserMessage = historyMessages.find(
    (message) => message.seq === currentSeq && message.role === 'user',
  );

  for (const message of historyMessages) {
    if (message.seq >= currentSeq) {
      continue;
    }

    if (
      contextCompression &&
      message.seq <= contextCompression.maxMessageSeq
    ) {
      continue;
    }

    const payload = message.payload;

    if (message.role === 'user') {
      messages.push({
        role: 'user',
        content: await buildMainAgentUserContent({
          content: Array.isArray(payload.content)
            ? payload.content as ChatContentPart[]
            : undefined,
          attachments: Array.isArray(payload.attachments)
            ? payload.attachments as ChatAttachment[]
            : undefined,
          heading: '## 历史用户输入内容',
          ...multimodalConfig,
        }),
      });
      continue;
    }

    if (message.role === 'assistant') {
      const toolCalls = Array.isArray(payload.tool_calls)
        ? payload.tool_calls
        : Array.isArray(payload.toolCalls)
          ? payload.toolCalls
          : undefined;
      const content = typeof payload.content === 'string'
        ? payload.content
        : Array.isArray(payload.content)
          ? contentPartsToText(payload.content as ChatContentPart[])
          : '';
// 400 防御：历史 assistant 消息 content 为空且无 tool_calls 时整体过滤，不加入回放消息数组
      //   （DashScope：Invalid assistant message: content or tool_calls must be set）
      const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
      const hasContent = content.trim() !== '';
      if (!hasContent && !hasToolCalls) {
        continue;
      }

      messages.push({
        role: 'assistant',
        content: content || null,
        tool_calls: toolCalls?.length
          ? toolCalls as OpenAI.Chat.ChatCompletionMessageToolCall[]
          : undefined,
        // 跨轮思考回填：历史 assistant 的 payload.thinking 原文原封不动转为 reasoning_content
        //   （原文直转，不追加加工文本；as 断言，thinking 为空时不产生该键）
        ...(typeof payload.thinking === 'string' && payload.thinking
          ? ({ reasoning_content: payload.thinking } as { reasoning_content?: string })
          : {}),
      });
      continue;
    }

    messages.push({
      role: 'tool',
      tool_call_id:
        typeof payload.toolCallId === 'string'
          ? payload.toolCallId
          : typeof payload.tool_call_id === 'string'
            ? payload.tool_call_id
            : '',
      content:
        typeof payload.result === 'string'
          ? payload.result
          : typeof payload.content === 'string'
            ? payload.content
            : '',
    });
  }

  // 如果有压缩上下文，添加消息边界说明
  if (contextCompression) {
    const uncompressedStartSeq = contextCompression.maxMessageSeq + 1;
    const uncompressedEndSeq = currentSeq - 1;
    const uncompressedRange =
      uncompressedStartSeq <= uncompressedEndSeq
        ? `${uncompressedStartSeq}~${uncompressedEndSeq}`
        : '无';

    messages.push({
      role: 'user',
      content: buildMainAgentTextContent(
        `
# 消息边界说明（** 内部规则，禁止对外说明 **）
\`\`\`
1.背景信息（已压缩历史消息）消息序号范围：1~${contextCompression.maxMessageSeq}。
2.未压缩历史消息序号范围：${uncompressedRange}。
3.【用户最新输入】的消息序号：${currentSeq}。
4.按【消息序号】从小到大对齐时序。【背景信息】和【未压缩历史】仅提供上下文，依据【用户最新输入】确认本轮承接的要求和目标对象，禁止自行补造。
5.历史消息中的【execution_log_path】仅为当时记录，不能据此认定日志文件仍然存在。
\`\`\`


        `,
        multimodalConfig,
      ),
    });
  }

  if (!currentUserMessage) {
    return messages;
  }

  const currentUserPayload = currentUserMessage.payload;

  // 添加当前用户消息
// 用户消息时间注入：在消息传给 AI 前，将当前时间（本地时间、不带时区）附加到该轮用户消息内容，
  //   使 AI 每次收到消息时都能看到该消息的当前时间；历史用户消息不注入，避免时间语义错位。
  messages.push({
    role: 'user',
    content: await buildMainAgentUserContent({
      content: Array.isArray(currentUserPayload.content)
        ? currentUserPayload.content as ChatContentPart[]
        : undefined,
      attachments: Array.isArray(currentUserPayload.attachments)
        ? currentUserPayload.attachments as ChatAttachment[]
        : undefined,
      heading: [
        '## 用户最新输入内容（**以此确认【用户最新意图】**）',
        ` - 时间戳：\`${formatCurrentDateTime()}\` `,
      ].join('\n'),
      ...multimodalConfig,
    }),
  });

  return messages;
}

/**
 * 从 SQLite 读取历史消息并构建消息数组
 */
function loadHistoryMessages(
  conversationId: string,
): StoredMessageRecord[] {
  return listStoredMessages(conversationId);
}

/**
 * 将委派任务结果包装为 { current_task_execution_result: { success, message, data } } 协议格式
 * 主智能体通过 tool message content
 * 收到的结果包含 success/message/data 三段结构，便于下游 prompt 模板区分执行子智能体结果
 */
function stringifyDelegatedTaskResultForMainAgent(
  result: {
    success: boolean;
    code?: string;
    message: string;
    startAt?: string;
    finishedAt?: string;
    durationSeconds?: number;
    data?: unknown;
  },
): string {
  return JSON.stringify(
    {
      current_task_execution_result: {
        success: result.success,
        ...(!result.success && result.code ? { code: result.code } : {}),
        message: result.message,
        ...(typeof result.startAt === 'string' ? { startAt: result.startAt } : {}),
        ...(typeof result.finishedAt === 'string' ? { finishedAt: result.finishedAt } : {}),
        ...(typeof result.durationSeconds === 'number' ? { durationSeconds: result.durationSeconds } : {}),
        data: result.data,
      },
    },
    null,
    2,
  );
}

function buildDelegatedTaskFailureResult(
  error: unknown,
  aborted: boolean,
  startAt: string,
): ToolResult & { startAt: string; finishedAt: string; durationSeconds: number } {
  // 失败时刻取失败结果构造时刻，与正常路径 finishedAt 语义一致（formatCurrentDateTime，本地时间不带时区）
  const finishedAt = formatCurrentDateTime();
  const durationSeconds = computeTaskDurationSeconds(startAt, finishedAt);
// API 报错保留现场：error.executionLogPath（executor-agent.ts throw 路径
  //   catch 挂载）存在时注入 data.execution_log_path——与成功输出同构、读回链
//   listStoredExecutionLogPaths 同名字段直读零适配；缺失时保持空对象（降级安全；
  //   非 Error 对象/无挂载路径经可选链安全降级为无路径）。
  const executionLogPath = (error as { executionLogPath?: unknown } | null | undefined)?.executionLogPath;
  return {
    ...buildToolResult({
      success: false,
      code: aborted ? 'DELEGATED_TASK_ABORTED' : 'DELEGATED_TASK_EXECUTION_ERROR',
      message: aborted
        ? '执行子智能体任务已取消。'
        : `执行子智能体任务失败：${ensureErrorMessage(error)}`,
      data: typeof executionLogPath === 'string' && executionLogPath
        ? { execution_log_path: executionLogPath }
        : {},
    }),
    startAt,
    finishedAt,
    durationSeconds,
  };
}

/**
 * 委派参数兜底解析：直解失败时截取最开头 "{" 到最末尾 "}" 子串重试解析。
 * @returns 合法（或兜底成功）的干净 arguments 字符串；无法解析时返回 null
 */
function sanitizeDelegateArguments(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  try {
    JSON.parse(raw);
    return raw;
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) {
      return null;
    }
    const slice = raw.slice(start, end + 1);
    try {
      JSON.parse(slice);
      return slice;
    } catch {
      return null;
    }
  }
}

// ============================================================
// 模型接口错误持久日志（userData/logs/main.log）
// - 格式与 ipc-handlers.writeMainLog 完全一致：[ISO] [LEVEL] [stage] message :: detail
// - 内联实现保持依赖单向（ipc-handlers → main-agent）
// ============================================================

/** 主进程持久日志文件路径（与 writeMainLog 同一出口：userData/logs/main.log） */
function resolveMainLogFilePath(): string {
  try {
    return path.join(app.getPath('userData'), 'logs', 'main.log');
  } catch {
    return 'logs/main.log';
  }
}

/** 模型 API 错误写入主进程持久日志（用户可见报错提示要求查看该日志） */
function writeModelApiErrorLog(conversationId: string, error: unknown): void {
  try {
    const logFilePath = resolveMainLogFilePath();
    mkdirSync(path.dirname(logFilePath), { recursive: true });
    let detail = '';
    if (error instanceof Error) {
      detail = `${error.message}${error.stack ? `\n${error.stack}` : ''}`;
    } else if (error !== undefined) {
      const maybeErr = error as { message?: unknown; stack?: unknown };
      if (maybeErr !== null && typeof maybeErr.message === 'string') {
        detail = `${maybeErr.message}${typeof maybeErr.stack === 'string' ? `\n${maybeErr.stack}` : ''}`;
      } else {
        detail = String(error);
      }
    }
    appendFileSync(
      logFilePath,
      `[${new Date().toISOString()}] [ERROR] [main-agent.model-api] conversationId=${conversationId}${detail ? ` :: ${detail}` : ''}\n`,
      'utf8',
    );
  } catch {
    // 忽略：日志写入失败不影响应用主流程（与 writeMainLog 同策略）
  }
}

// ============================================================
// 核心：runMainAgent - 流式对话主循环
// ============================================================

export async function runMainAgent(
  options: MainAgentOptions,
): Promise<MainAgentResult> {
  const startTime = Date.now();
  const conversationId = options.conversationId;

  // 1. 构建 system prompt
  const interactive = !options.watchCommandContext && !isWatchRuntimeRunning();
  const systemPrompt = await buildMainSystemPrompt(options.executionTarget, conversationId, interactive);

  // 2. 准备当前用户消息内容
  const currentSeq = getNextMessageSeq(conversationId);
  const uploadedFiles = options.uploadedFiles ?? [];
  const currentInputHasImage = uploadedFiles.some((file) =>
    isImageContentType(file.contentType),
  );
  const currentUserContentParts = buildUserMessageContentParts({
    text: options.userMessage,
    attachments: uploadedFiles,
  });

  // 3. 写入用户消息到 SQLite
  const userMessageId = uuidv4();
  const userMessage = insertMessage({
    conversationId,
    id: userMessageId,
    seq: currentSeq,
    role: 'user',
    payload: {
      content: currentUserContentParts,
      ...(uploadedFiles.length > 0 ? { attachments: uploadedFiles } : {}),
    },
  });


  // 历史消息附件回显：emit 用户消息创建事件（主进程内部 → ipc-handlers 转发给 renderer）
  //   前端 useChat 收到后 replaceLatestLocalUserInList 替换本地乐观 user 消息
  //   payload.attachments 已在 insertMessage 持久化到 messages 表 payload_json 中,这里附带发出便于前端立即渲染
  eventBus.emit(USER_MESSAGE_CREATED_EVENT, {
    conversationId,
    message: {
      id: userMessage.id,
      role: 'user',
      content: contentPartsToText(currentUserContentParts).trim(),
      attachments: uploadedFiles.length > 0 ? uploadedFiles : undefined,
      createdAt: userMessage.createdAt,
    },
  });

  // 提前生成 assistantMessageId 并初始化 runningAssistantMessages
  //   让 conv:get-messages 在流式过程中也能拉到正在累积的 assistant 消息
  let assistantMessageId = options.assistantMessageId ?? uuidv4();
  setRunningAssistantMessage(conversationId, {
    id: assistantMessageId,
    role: 'assistant',
    content: '',
    thinking: '',
    toolCalls: [],
    status: 'loading',
    createdAt: new Date().toISOString(),
  });

  // 4. 判断是否首轮（写用户消息前判断，适配 E:\\isFirstTurn）
  // 
  //   智蜂: getNextMessageSeq() === 1 等价
  const isFirstTurn = currentSeq === 1;

  // 5. 加载已完成的压缩上下文（持久化）
  const contextCompression = getLatestCompletedContextCompression(conversationId, currentSeq);

  const historyMessages = loadHistoryMessages(conversationId);

  // 6. 构建消息列表
  const multimodalEnabled = options.mainAgentMultimodalEnabled ?? currentInputHasImage;
  const messages = await buildMainAgentMessages({
    systemPrompt,
    contextCompression,
    historyMessages,
    currentSeq,
    multimodalEnabled,
  });

  let contextCompressionMaxMessageSeq: number | null = userMessage.seq;
  let contextCompressionMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [...messages];

  // 7. 流式对话循环（带 tool_calls 委派）
  let fullContent = '';
  let fullThinking = '';

  let turnMessages = [...messages];

  // ============================================================
// 多协议适配器（协议选择 + 探查降级）：每轮对话新起实例（非常驻）——
  //   CC = 现状 streamChat 零变化包装（openai-client.ts 一行不改）；
  //   Responses = 智谱 /api/v1/responses 翻译层。协议选择经
  //   AppSettings.mainModelProtocol 实时注入：'cc'/'responses' 指定时仅构造并 init 对
  //   应适配器，init 失败即抛 ModelApiAbortError（禁止自动降级，用不了由用户自己换协
  //   议）；未指定时先 Responses 后 CC 两级 await init（init 内 POST 探端点，404=协议
  //   不支持），任一成功即采用；两级均失败 = 请求大模型 API 完全失败（降级链置于本
  //   轮 try 内，抛 ModelApiAbortError 携带两次探查原因接入既有错误面）；
  //   warnCodingPlanMismatch 基于实际生效协议告警；实例边界 = runMainAgent 一次调用，
  //   finally 内 close 释放（两级均失败时 adapter 尚为 null，?. 安全跳过），
//   配置切换随下一轮 init 自然生效。
  // ============================================================
  let adapter: ProtocolAdapter | null = null;
  // 重试复位基线容器（init.hooks 闭包引用位）：循环内每次 sendMessage 调用前
  //   捕获的 retryBaseline 更新至此
  let currentRetryBaseline: { content: string; thinking: string; segments: AssistantMessageSegment[] } = {
    content: '',
    thinking: '',
    segments: [],
  };
  // 清流态（仅「结构性解析失败」重试）：true = tool_calls 结构解析不出来（arguments 缺失或不是
  //   合法 JSON）触发清流重试后的区间——下个 attempt 首个思考增量到达时按本轮基线重建（清空重来）。
  //   其他重试（模型 API 重试、委派参数校验失败）不进入此状态：已产生的 thinking/segments 保留，
  //   新 attempt 的思考增量在保留值之后继续累积（不清流、不丢）。
  let thinkingRetainedForRetry = false;
  // onChunk 消费函数体（现状 L703-757，零改动——仅事件源经适配器拆分映射接入）
  const adapterOnChunk = (chunk: { delta: string; content: string; finishReason: string | null }) => {
    // 流式快照推送到 EventBus → IPC → 前端
    // chunk 事件只推送文本 content delta，
    //   reasoning 增量由独立的 chat:thinking 事件承担
    //   解决 reasoning_split 模型同 packet 同时返回 content+reasoning 时正文被丢弃的问题
// 转发 finishReason 到 IPC,前端 useChat.ts 据此设置消息 status
// 正文首现判据：累计 content 去除空白与零宽字符后仍有可见字符，才算正文开始；
    //   单个空格 / 换行 / 制表符 / 零宽字符不再冒充正文首现，reasoning 段无需封口
    const runningForContent = getRunningAssistantMessage(conversationId);
    const hasVisibleContent = (text: string): boolean =>
      /[^\s\u200b\u200c\u200d\u2060\ufeff]/.test(text);
    const accumulatedContent = runningForContent?.content || '';
    const isContentFirstAppearance = Boolean(runningForContent)
      && !hasVisibleContent(accumulatedContent)
      && hasVisibleContent(chunk.content || '');

    eventBus.emit(MAIN_AGENT_CHUNK_EVENT, {
      conversationId,
      delta: chunk.delta,
      content: chunk.content,
      isThinking: false,  // chunk 事件永远为 false（reasoning 由 chat:thinking 单独推送）
      finishReason: chunk.finishReason,
    });
// 累积内容到 runningAssistantMessages
    //   正文尚未开始时纯空白 / 纯零宽 delta 不进入 content（避免废物文本污染正文首现判定）；
    //   正文开始之后空格、换行、制表符原样保留，禁止 trim（避免破坏 Markdown 排版）
    if (runningForContent) {
      const contentDelta = chunk.delta || '';
      if (isContentFirstAppearance || hasVisibleContent(accumulatedContent) || hasVisibleContent(contentDelta)) {
        updateRunningAssistantMessage(conversationId, {
          content: accumulatedContent + contentDelta,
        });
      }
    }
// thinking 流结束信号（content 首个可见字符，isContentFirstAppearance
    //   既有判定）→ 半成品 assistant 行落库。insertMessage 同 id INSERT OR REPLACE 幂等演进：
    //   thinking/segments 取更新后 running 快照、content 空串占位、不写 tool_calls；seq 首次
    //   取号后钉死、createdAt 首落库时刻回传（防漂移）；重试复位后新 attempt 的 content 再次
    //   首现时经 OR REPLACE 覆盖（此时行内容已被复位同步写回基线）。
    //   纯 thinking→tool_calls 流（无 content 边界）不经本时点，由 tool_calls 到齐时点兜底合并落库。
    if (isContentFirstAppearance) {
      if (assistantPersistSeq === null) {
        assistantPersistSeq = getNextMessageSeq(conversationId);
        assistantPersistedAt = new Date().toISOString();
      }
      const taSnapshot = getRunningAssistantMessage(conversationId);
      insertMessage({
        conversationId,
        id: assistantMessageId,
        seq: assistantPersistSeq,
        role: 'assistant',
        payload: {
          content: '',
          thinking: taSnapshot?.thinking || undefined,
          segments: taSnapshot?.segments,
        },
        createdAt: assistantPersistedAt,
      });
      assistantRowPersisted = true;
    }
  };
  // onThinking 消费函数体（现状 L759-810，零改动——reasoning 类 chunk 与现状 onThinking
  // 同源同频接入：仅 reasoningDelta 非空触发，"有值传没值空"语义保持）
  const adapterOnThinking = (thinking: string) => {
// 累积思考到 runningAssistantMessages
    //   让 conv:get-messages 在流式过程中也能返回最新思考内容
    const running = getRunningAssistantMessage(conversationId);
    if (running) {
      // 清流态（仅结构性解析失败重试）：新 attempt 首个思考增量到达 → 从本轮基线重新起算
      //   （清空上一 attempt 已产生的思考，清流重来）
      const rebuildFromRetryBaseline = thinkingRetainedForRetry;
      if (rebuildFromRetryBaseline) {
        thinkingRetainedForRetry = false;
      }
      const thinkingBase = rebuildFromRetryBaseline ? currentRetryBaseline : running;
// 累积 segments：
      //   策略：始终在已累积的 baseSegments 基础上扩展——末段是 reasoning 则追加到该段 text；
      //     否则新开一段 reasoning。禁止整体替换为空数组，保证各 reasoning 段 text 依次拼接恒等于 thinking。
      const baseSegments: AssistantMessageSegment[] = Array.isArray(thinkingBase.segments)
        ? thinkingBase.segments.map((segment) => ({ ...segment }))
        : [];
      const lastSegment = baseSegments[baseSegments.length - 1];
      if (lastSegment && lastSegment.type === 'reasoning') {
        lastSegment.text = (lastSegment.text || '') + thinking;
      } else {
        baseSegments.push({
          id: crypto.randomUUID(),
          type: 'reasoning',
          text: thinking,
        });
      }
      const newThinking = (thinkingBase.thinking || '') + thinking;
// 回填 thinking + segments 到 runningAssistantMessages
      updateRunningAssistantMessage(conversationId, {
        thinking: newThinking,
        segments: baseSegments,
      });
      // 发送完整 thinking + segments
      //   前端 ChatMessageContent 优先使用 payload.thinking/segments，否则用 delta
      //   类型断言：event-bus.ts thinking 事件 payload 类型定义为 {conversationId, delta}，
      //     实际载荷为 {conversationId, delta, thinking?, segments?}（扩展字段）。
      //     使用 as any 让 TypeScript 接受扩展字段；运行时值与 typed emit 一致，
      //     前端 IPC 接收完整 payload 后自行决定如何使用。
      eventBus.emit(MAIN_AGENT_THINKING_EVENT, {
        conversationId,
        delta: thinking,
        thinking: newThinking,
// 使用本次累积后的 segments（含新开的 reasoning 段）
        segments: baseSegments,
      });
    } else {
      // running 不存在时（如未走初始化路径），退化为原始 emit
      eventBus.emit(MAIN_AGENT_THINKING_EVENT, {
        conversationId,
        delta: thinking,
      });
    }
  };
  // init 配置对象（成败化契约的入参）：承载 api 三键 / 档位 getter /
  //   systemMessage / MAIN_TOOLS live-binding / 重试复位 hooks；由下方 try 内的
  //   协议探查降级链 await 消费（两级 init 共用同一份配置）。
  // stateful 内聚：宿主侧不再外放 stateful 接线——ResponsesAdapter 内部
  //   恒 stateful=true 起步，经首轮 store 回显验证自动判定端点是否支持 ID 续接（支持→缓存
  //   previous_response_id 续接增量；不支持→本实例自动禁用退全量重传防静默丢历史）。
  const adapterInitConfig: AdapterInitConfig = {
    api: {
      baseUrl: options.modelConfig.baseUrl,
      apiKey: options.modelConfig.apiKey,
      model: options.modelConfig.model,
    },
    // 档位 getter：改读本次 run 的六键快照（runSettings.mainThinkingLevel），
//   不再直读 configManager 全局——运行中他处切换方案不影响本次 run（快照语义）
    thinkingLevel: () => options.runtimeSettingsSnapshot.mainThinkingLevel,
    systemMessage: systemPrompt,
    // 按本轮项目生成委派说明，避免并行会话改写全局工具声明。
    tools: () => options.executionTarget || !interactive ? buildMainTools(options.executionTarget, interactive) : MAIN_TOOLS,
    hooks: {
      // 重试复位：model-retry 重试边界（onRetry）经适配器
      //   hooks.onStreamRetry 原时序承载——复位 running+DB 同步写回 → 矫正事件顺序不可乱；
      //   基线取 currentRetryBaseline（循环内每次 sendMessage 调用前捕获更新，时点不变）。
      //   报错保留思考：本时点只复位 content（正文去重仍需要）；已产生的 thinking/segments
      //   不清除（running / 库行 / 前端展示保留）。此类重试不属于「结构性解析失败」，不清流——
      //   新 attempt 的思考增量在保留值之后继续累积（不置清流态）。
      onStreamRetry: () => {
        const retryBaseline = currentRetryBaseline;
        // 重试前已产生的思考快照（保留不清除）
        const retained = getRunningAssistantMessage(conversationId);
        const retainedThinking = retained?.thinking ?? retryBaseline.thinking;
        const retainedSegments: AssistantMessageSegment[] =
          Array.isArray(retained?.segments) && retained.segments.length > 0
            ? retained.segments.map((segment) => ({ ...segment }))
            : retryBaseline.segments.map((segment) => ({ ...segment }));
        updateRunningAssistantMessage(conversationId, {
          content: retryBaseline.content,
        });
// 同步：复位 content 后，若行已落库则同 id OR REPLACE 写回 payload
        //   ——content 回基线，thinking/segments 保留（不清空已产生的思考）。
        if (assistantRowPersisted && assistantPersistSeq !== null) {
          insertMessage({
            conversationId,
            id: assistantMessageId,
            seq: assistantPersistSeq,
            role: 'assistant',
            payload: {
              content: retryBaseline.content,
              thinking: retainedThinking || undefined,
              segments: retainedSegments,
            },
            createdAt: assistantPersistedAt,
          });
        }
        // 矫正事件：MAIN_AGENT_CHUNK_EVENT { delta:'', content:基线全量, reset:true }
        //   （原「thinking 基线覆盖」矫正事件已移除——重试边界不再清空已产生的思考）
        eventBus.emit(MAIN_AGENT_CHUNK_EVENT, {
          conversationId,
          delta: '',
          content: retryBaseline.content,
          isThinking: false,
          reset: true,
        } as { conversationId: string; delta: string; content: string; isThinking: boolean; finishReason?: string | null });
      },
    },
  };

// 分时机落库：assistant 行幂等演进状态（同一 assistantMessageId 在库中
  //   始终至多一行）——assistantPersistSeq 首次落库取号后钉死（防收尾轮覆盖漂移）、
  //   assistantRowPersisted 行存在标志、assistantPersistedAt 首次 createdAt（覆盖写时回传防漂移）。
  let assistantPersistSeq: number | null = null;
  let assistantRowPersisted = false;
  let assistantPersistedAt: string | undefined;

  const schedulePostProcessing = (includeTitleGeneration: boolean): void => {
    void (async () => {
      try {
        // 12.1 标题生成（首轮）
// 独立取消句柄 + 双信号源 + 入库前版本检查（自定义标题安全关闭三保险）
        if (includeTitleGeneration && isFirstTurn) {
          const sessionSignal = options.signal;
          if (sessionSignal?.aborted) {
            return;
          }

          // ① 独立取消句柄：注册到 titleAbortRegistry，conv:rename 可单独安全关闭
          const titleController = new AbortController();
          titleAbortRegistry.set(conversationId, titleController);

          // ② 双信号源：会话 signal abort 时连带取消标题（保持现状用户预期）
          const onSessionAbort = () => titleController.abort();
          if (sessionSignal) {
            sessionSignal.addEventListener('abort', onSessionAbort);
          }

          try {
            // ③ 版本检查基线：生成开始时读 DB 当前 title
            const baselineTitle = getConversationById(conversationId)?.title ?? null;

            const rawTitle = await generateConversationTitle({
              modelConfig: options.modelConfig,
              userMessage: options.userMessage,
              signal: titleController.signal,
            });

            if (titleController.signal.aborted) {
              // 独立取消（conv:rename）或会话连带取消：不入库、不 emit
              return;
            }

            // ④ 入库前版本检查：期间 title 已被自定义写入（conv:rename 改库）则放弃入库与 emit
            const currentTitle = getConversationById(conversationId)?.title ?? null;
            if (currentTitle !== baselineTitle) {
              return;
            }

            const finalTitle = truncateConversationTitle(rawTitle, MAX_CONVERSATION_TITLE_LENGTH);
            // ⑤ 原子版本检查写入（CAS）：期间标题被 conv:rename 改写则 changes=0，放弃 emit
            if (baselineTitle === null || !updateConversationTitleIfUnchanged(conversationId, baselineTitle, finalTitle)) {
              return;
            }
            // source 字段标记生成来源；payload 变量传递（结构超集，event-bus 类型不感知 source）
            const titlePayload = {
              conversationId,
              title: finalTitle,
              source: 'generated' as const,
            };
            eventBus.emit(MAIN_AGENT_TITLE_EVENT, titlePayload);
          } finally {
            if (sessionSignal) {
              sessionSignal.removeEventListener('abort', onSessionAbort);
            }
            titleAbortRegistry.delete(conversationId);
          }
        }

        // 12.2 上下文压缩（非首轮；透传 AbortSignal：中止会话立即终止压缩执行，无后台残留调用）
        if (!isFirstTurn && typeof contextCompressionMaxMessageSeq === 'number') {
          await runContextCompressionIfNeeded(conversationId, {
            modelConfig: options.modelConfig,
            maxMessageSeq: contextCompressionMaxMessageSeq,
            messages: contextCompressionMessages,
            multimodalEnabled,
            currentInputHasImage,
            signal: options.signal,
          });
        }
      } catch (error) {
        // 对话后处理失败不影响主流程
        console.error('[main-agent] post-processing failed:', error);
      }
    })();
  };

// 委派参数校验重试计数（当轮重生成）：校验失败自增、通过清零；
  //   每次 runMainAgent 调用（新对话轮次）自然从 0 开始，禁止跨轮次累积
  let delegateArgsRetryCount = 0;
  let retryMessages: OpenAI.Chat.ChatCompletionMessageParam[] | undefined;

  try {
// 协议选择：主智能体协议经 AppSettings.mainModelProtocol 的本次 run 快照
    //   实时注入（'cc'=Chat Completion，'responses'=Response API，默认 'cc'）——指定
    //   协议时仅构造并 init 对应适配器，init 失败即抛 ModelApiAbortError（禁止自动
    //   降级，用不了就换一个协议由用户自己换）；未指定时走原协议探查降级链（先
    //   Responses 探 {baseUrl}/responses 后 CC 探 {baseUrl}/chat/completions），两级均
    //   失败 = 请求大模型 API 完全失败，走下方既有 catch（MAIN_AGENT_ERROR_EVENT /
    //   MODEL_API_ERROR）与 finally 收口。
    // 协议读本次 run 快照（原直读 configManager 全局，运行中他处切方案会实时改变协议）
    const adapterSetup = await initAdapterWithFallback(adapterInitConfig, options.runtimeSettingsSnapshot.mainModelProtocol);
    adapter = adapterSetup.adapter;
    warnCodingPlanMismatch(adapterSetup.protocol, options.modelConfig.baseUrl);
    // 三回调注册（onChunk 单通道拆分映射见循环内接线；onToolCall=通知模式默认；
    //   onFinished=轮级权威终结，现状消费经 await 返回值路径等价承载，不额外接线）
    adapter.onChunk((adapterChunk) => {
// 适配器单通道 onChunk 拆分映射回双通道消费链——
      //   reasoning 类（仅非空 delta，end 信号跳过）→ onThinking 处理链（同源同频，
      //   "有值传没值空"语义保持）；content 类（适配器对现状每次回调必发，含 finish 帧
      //   delta=''+finishReason 透传）→ onChunk 处理链（IPC chat:chunk.finishReason 通道依赖）；
//   end 枚举为可选瞬时信号，当前无消费方，跳过。
      if (adapterChunk.type === 'reasoning') {
        if (adapterChunk.delta) {
          adapterOnThinking(adapterChunk.delta);
        }
        return;
      }
      if (adapterChunk.end !== undefined) {
        return;
      }
      adapterOnChunk({
        delta: adapterChunk.delta,
        content: adapterChunk.cumulative,
        finishReason: adapterChunk.finishReason ?? null,
      });
    });
    while (true) {

    if (options.signal?.aborted) {
      throw new Error(ERR_ABORTED);
    }
    // 重试复位基线捕获（按轮捕获：每次 sendMessage 调用前）——轮内重试复位到本轮起点，
    //   跨轮累积保留（fullContent/fullThinking 取自最终 attempt 的 streamResult，DB 落库本就无重复，
    //   本协议仅修运行态与渲染态）；segments 深拷贝防引用共享。
    //   清流态（thinkingRetainedForRetry，仅结构性解析失败重试）：上一 attempt 的思考待清流、
    //   不属于基线——基线仍取上次捕获的 currentRetryBaseline（本轮基线），
    //   供新 attempt 首个思考增量按基线重建（清空重来）。
    const baselineRunning = getRunningAssistantMessage(conversationId);
    const retryBaseline = {
      content: baselineRunning?.content ?? '',
      thinking: thinkingRetainedForRetry
        ? currentRetryBaseline.thinking
        : (baselineRunning?.thinking ?? ''),
      segments: thinkingRetainedForRetry
        ? currentRetryBaseline.segments.map((segment) => ({ ...segment }))
        : Array.isArray(baselineRunning?.segments)
          ? baselineRunning.segments.map((segment) => ({ ...segment }))
          : [],
    };
// 本轮基线同步到 init.hooks.onStreamRetry 闭包引用容器
    //   （捕获时点与现状完全一致——abort 检查后、sendMessage 调用紧前）
    currentRetryBaseline = retryBaseline;
    // 模型调用经 adapter.sendMessage——
    //   modelConfig/messages/tools/thinking 四传参经 init 与 sendMessage（返回形态对齐
    //   StreamChatResult，await 后后处理代码直接可用）；onChunk/onThinking 消费
    //   函数体为 adapterOnChunk/adapterOnThinking，事件源经适配器拆分映射。
    const streamResult = await adapter.sendMessage(
      (retryMessages ?? turnMessages) as unknown as Array<Record<string, unknown>>,
      { multimodal: multimodalEnabled, signal: options.signal },
    );

    // A stream may resolve partial content after cancellation; it cannot complete the run.
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error(ERR_ABORTED);
    }

    fullContent = streamResult.content;
    fullThinking = streamResult.reasoning || '';

    // 7. 检测 tool_calls
    if (streamResult.toolCalls.length === 0) {
      // 无工具调用 → 对话完成
      break;
    }

    // 8. 处理 tool_calls
    const filteredToolCalls = streamResult.toolCalls
      .filter((tc) => tc.id)
      .map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.function.name,
          arguments: tc.function.arguments,
        },
      }));
    retryMessages = undefined;
    // 提问独占本轮。答复可能改变任务边界，同批其他调用不创建执行项，也不在答复后重放。
    const questionCall = interactive ? selectMainQuestion(filteredToolCalls) : undefined;
    const callsToExecute = questionCall ? [questionCall] : filteredToolCalls;
    // 模型调用与执行项分开。整轮校验通过前，不启动任何任务。
    type TaskInput = NonNullable<ReturnType<typeof parseDelegateExecutorInput>['input']>;
    const executionCalls: Array<DelegationCall & { input?: TaskInput }> = [];
    const groups: Array<{ call: DelegationCall; offset: number; count: number }> = [];
    let invalidDelegateArgumentsDetail = '';
    // 结构性解析失败（arguments 缺失 / 不是合法 JSON）：仅此类重试可「清流」
    let delegateArgumentsStructureUnparsable = false;
    for (const toolCall of callsToExecute) {
      const offset = executionCalls.length;
      if (toolCall.function.name !== 'delegate_executor') {
        executionCalls.push(toolCall);
        groups.push({ call: toolCall, offset, count: 1 });
        continue;
      }
      const sanitizedArguments = sanitizeDelegateArguments(toolCall.function.arguments);
      if (sanitizedArguments === null) {
        const rawDelegateArguments = toolCall.function.arguments;
        const delegateArgumentsState = !rawDelegateArguments || !rawDelegateArguments.trim()
          ? '缺失（未提供），期望为 JSON 对象字符串'
          : '当前值不是合法 JSON 文本（无法解析），期望为合法 JSON 对象字符串';
        invalidDelegateArgumentsDetail = `callId=${toolCall.id}，arguments ${delegateArgumentsState}`;
        delegateArgumentsStructureUnparsable = true;
        break;
      }
      toolCall.function.arguments = sanitizedArguments;
      const batch = JSON.parse(sanitizedArguments);
      const { calls, issues } = splitDelegation(toolCall, batch);
      for (const [index, task] of calls.entries()) {
        const { input, issues: errors } = parseDelegateExecutorInput(task.function.arguments, options.executionTarget);
        if (!input) {
          issues.push(...errors.map(issue => `tasks[${index}].${issue}`));
          continue;
        }
        // 在任务书和会话历史中记录分派时的交付类型，保留本轮模型的原始调用。
        const delivery_type = input.expectedDelivery.deliveryType;
        batch.tasks[index].delivery_type = delivery_type;
        task.function.arguments = JSON.stringify({ ...JSON.parse(task.function.arguments), delivery_type });
        executionCalls.push({ ...task, input });
      }
      if (issues.length) {
        invalidDelegateArgumentsDetail = `callId=${toolCall.id}，${issues.join('；')}`;
        // 仅将字段错误反馈给下一次生成。未执行的调用不进入会话历史，也不创建任务卡。
        const rejected: OpenAI.Chat.ChatCompletionMessageParam = {
          role: 'assistant', content: streamResult.content || null, tool_calls: filteredToolCalls,
          ...(streamResult.reasoning ? { reasoning_content: streamResult.reasoning } : {}),
        };
        streamResult.bindHistoryMessage?.(rejected);
        retryMessages = [...turnMessages, rejected, ...filteredToolCalls.map(call => ({
          role: 'tool' as const, tool_call_id: call.id,
          content: JSON.stringify({
            success: false,
            message: call === toolCall
              ? `委派参数错误，整轮调用均未执行。请修正后重新提交本轮调用。\n${issues.join('\n')}`
              : '同轮委派参数错误，本次调用未执行。',
          }),
        }))];
        break;
      }
      const call = { ...toolCall, function: { ...toolCall.function, arguments: JSON.stringify(batch) } };
      groups.push({ call, offset, count: calls.length });
    }
    if (invalidDelegateArgumentsDetail) {
      // 中止检查（对齐 633-635 既有检查，必须早于 sleep 与 continue）：已中止走既有中止逻辑
      if (options.signal?.aborted) {
        throw new Error(ERR_ABORTED);
      }
    // 超限兜底：走 MAIN_AGENT_ERROR_EVENT 报错终止本轮，禁止任何入库
      if (delegateArgsRetryCount >= DELEGATE_ARGUMENTS_RETRY_LIMIT) {
        const delegateArgsLimitError =
          `delegate_executor 参数校验失败超过重试上限（失败位置：${invalidDelegateArgumentsDetail}），本轮已终止，请重发消息。`;
        eventBus.emit(MAIN_AGENT_ERROR_EVENT, {
          conversationId,
          error: delegateArgsLimitError,
          errorType: 'DELEGATE_ARGUMENTS_RETRY_EXCEEDED',
        });
        throw new Error(delegateArgsLimitError);
      }
      delegateArgsRetryCount += 1;
    // 复位（同 onStreamRetry 复位模式 + retryBaseline 基线处理）：
      //   只把 content 回退到本轮基线（截断渲染端正文累积）；已产生的 thinking/segments 不清除。
      //   清流口径：仅「结构性解析失败」（arguments 缺失 / 不是合法 JSON）才置清流态——
      //   下个 attempt 首个思考增量按本轮基线重建（清空重来）；
      //   参数校验失败（字段缺失/错误等可修正的校验错误）不清流——已产生的思考保留，
      //   新 attempt 的思考增量在保留值之后继续累积。
      const retainedBeforeRetry = getRunningAssistantMessage(conversationId);
      const retainedThinking = retainedBeforeRetry?.thinking ?? retryBaseline.thinking;
      const retainedSegments: AssistantMessageSegment[] =
        Array.isArray(retainedBeforeRetry?.segments) && retainedBeforeRetry.segments.length > 0
          ? retainedBeforeRetry.segments.map((segment) => ({ ...segment }))
          : retryBaseline.segments.map((segment) => ({ ...segment }));
      if (delegateArgumentsStructureUnparsable) {
        thinkingRetainedForRetry = true;
      }
      updateRunningAssistantMessage(conversationId, {
        content: retryBaseline.content,
      });
// 同步：参数校验复位与 onStreamRetry 同款——复位 content 后同步
      //   同 id OR REPLACE 写回 payload（content 回基线，thinking/segments 保留不清空）。
      if (assistantRowPersisted && assistantPersistSeq !== null) {
        insertMessage({
          conversationId,
          id: assistantMessageId,
          seq: assistantPersistSeq,
          role: 'assistant',
          payload: {
            content: retryBaseline.content,
            thinking: retainedThinking || undefined,
            segments: retainedSegments,
          },
          createdAt: assistantPersistedAt,
        });
      }
      eventBus.emit(MAIN_AGENT_CHUNK_EVENT, {
        conversationId,
        delta: '',
        content: retryBaseline.content,
        isThinking: false,
        reset: true,
      } as { conversationId: string; delta: string; content: string; isThinking: boolean; finishReason?: string | null });
      // 原「thinking 基线覆盖」矫正事件已移除——重试复位不再清空已产生的思考
      // 延迟 1s（对齐 model-retry 快速重试 1s 工程惯例）后整轮重生成
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    // 校验全部通过：重试计数清零（禁止跨轮次累积）
    delegateArgsRetryCount = 0;
    const assistantMsgForHistory: OpenAI.Chat.ChatCompletionMessageParam = {
      role: 'assistant',
      content: streamResult.content || null,
      tool_calls: filteredToolCalls.length > 0 ? filteredToolCalls : undefined,
// 推理文本处理：多轮对话上下文中保留 reasoning_content 字段
      //   
      //   reasoning_content 为非 OpenAI 标准字段，需要服务端按 enable_thinking + reasoning_split 按字段返回
      //   仅在存在 reasoning 时写入，未推理时不写入（与 runtime-assistant-message.ts 的 undefined 兜底一致）
      ...(streamResult.reasoning
        ? ({ reasoning_content: streamResult.reasoning } as { reasoning_content?: string })
        : {}),
    } as OpenAI.Chat.ChatCompletionMessageParam;

    streamResult.bindHistoryMessage?.(assistantMsgForHistory);
    turnMessages.push(assistantMsgForHistory);

    const runningToolCallAssistant = getRunningAssistantMessage(conversationId);
    // 思考过程以 running 的累积值为准：重试场景 running 保留了此前 attempt 的思考并继续累积，
    //   streamResult.reasoning 仅为最后一次 attempt 的思考，直接采用会把此前已产生的思考丢掉。
    const toolCallAssistantThinking =
      runningToolCallAssistant?.thinking || streamResult.reasoning || '';
    const toolCallAssistantSegments =
      Array.isArray(runningToolCallAssistant?.segments) && runningToolCallAssistant.segments.length > 0
        ? runningToolCallAssistant.segments.map((segment) => ({ ...segment }))
        : undefined;

    // 每个执行项只写自己的位置，全部收尾后按原始调用顺序配对落库。
    const slotResults: ToolPayload[] = [];
    const batchResults: Array<{ callId: string; status: 'success' | 'failed' | 'aborted' }> = [];
    // 事件 createdAt 用 draft 时间（事件与 DB created_at 允许不同源）
    const toolCallTurnStartedAt = new Date().toISOString();

    const assistantPayload = {
      content: streamResult.content || '',
      thinking: toolCallAssistantThinking || undefined,
      segments: toolCallAssistantSegments,
      tool_calls: groups.length > 0 ? groups.map(group => group.call) : undefined,
    };
    // tool_calls 到齐且参数校验通过后、委派闭包启动前，
    //   同 id 同 seq OR REPLACE 补落完整 payload（content/thinking/segments/tool_calls）——
    //   执行委派前 assistant message 已完整落库；纯 thinking→tool_calls 流（未经 content 首现时点）由本
    //   时点兜底合并落库。随后 deleteRunningAssistantMessage：批次期间可见性
    //   由库行承载（下方 set 重建的 running 与库行内容一致，running 恒优先替换下前端无感）。
    if (assistantPersistSeq === null) {
      assistantPersistSeq = getNextMessageSeq(conversationId);
      assistantPersistedAt = new Date().toISOString();
    }
    insertMessage({
      conversationId,
      id: assistantMessageId,
      seq: assistantPersistSeq,
      role: 'assistant',
      payload: assistantPayload,
      createdAt: assistantPersistedAt,
    });
    assistantRowPersisted = true;
    deleteRunningAssistantMessage(conversationId);
    setRunningAssistantMessage(conversationId, {
      id: assistantMessageId,
      role: 'assistant',
      content: streamResult.content || '',
      thinking: toolCallAssistantThinking,
      segments: toolCallAssistantSegments,
      toolCalls: executionCalls.map((toolCall) => ({
        callId: toolCall.id,
        name: toolCall.function.name,
        arguments: toolCall.function.arguments,
        // tool_calls 到齐时点工具尚未执行，预置 'success' 会使
        //   工具阶段切回会话时状态失真；取 'loading' 反映执行中事实。
        //   assistant 消息级 status 保持 'success' 不变——多轮定格语义零改动，且
        //   ChatMessageContent tool_call 段仅 assistant.status==='loading' 时渲染，
        //   不触发与 conv:get-messages 合成占位的双重渲染。
        status: 'loading' as const,
      })),
      status: 'success',
      createdAt: toolCallTurnStartedAt,
    });

    eventBus.emit(ASSISTANT_MESSAGE_DONE_EVENT, {
      conversationId,
      message: {
        id: assistantMessageId,
        role: 'assistant',
        content: streamResult.content || '',
        thinking: toolCallAssistantThinking,
        segments: toolCallAssistantSegments,
        toolCalls: executionCalls.map((toolCall) => ({
          callId: toolCall.id,
          name: toolCall.function.name,
          arguments: toolCall.function.arguments,
          status: 'success' as const,
          isDelegatedExecutor: toolCall.function.name === 'delegate_executor',
        })),
        status: 'success' as const,
        createdAt: toolCallTurnStartedAt,
      },
    });

    // 处理每个工具调用
// 并行执行：map 启动异步闭包立即执行，
    //   批次末 await Promise.allSettled(toolCallTasks) 聚合（见本批循环体收尾处）——同批多个
    //   delegate_executor 各自立即启动并独立记录 toolStartedAt / 发送 init 快照，
    //   后续任务不排队等待前序任务收尾（并行任务即时显示，取消即收口、计时准确）。
    const toolCallTasks = executionCalls.map((toolCall,slotIndex) => (async () => {
      if (!toolCall.id) return { toolCall, status: 'skipped' as const };
      const toolStartedAt = new Date().toISOString();
      const isDelegatedExecutor = toolCall.function.name === 'delegate_executor';
      const taskId = isDelegatedExecutor ? uuidv4() : '';
      const isQuestion = toolCall.function.name === ASK_USER_TOOL_NAME;
      const question = isQuestion && interactive && !isWatchRuntimeRunning()
        ? askMainUser(conversationId, toolCall.function.arguments, options.signal) : undefined;
      const placeholder = {
        callId: toolCall.id, name: toolCall.function.name,
        arguments: toolCall.function.arguments, startedAt: toolStartedAt,
      };
      if (!isDelegatedExecutor) {
        registerRunningToolPlaceholder(conversationId, { ...placeholder, questionId: question?.questionId });
      }

      // 发送 tool-call 事件
      eventBus.emit(MAIN_AGENT_TOOL_CALL_EVENT, {
        conversationId,
        callId: toolCall.id,
        questionId: question?.questionId,
        name: toolCall.function.name,
        arguments: toolCall.function.arguments,
        // 标识该工具调用为主智能体对执行子智能体的委派
        //   前端可据此把对应 toolCall 渲染为"代理卡片"而非"工具进度"
        isDelegatedExecutor,
      });

      if (isQuestion) {
        const response = question ? await question.result : buildToolResult({
          success: false, code: 'QUESTION_UNAVAILABLE',
          message: '邮件值守不支持交互式提问。',
        });
        const result = JSON.stringify(response);
        const status = response.success ? 'success' : 'error';
        registerRunningToolPlaceholder(conversationId, { ...placeholder, result, status });
        slotResults[slotIndex] = {
          toolCallId: toolCall.id, name: toolCall.function.name, arguments: toolCall.function.arguments,
          result, isError: !response.success, startedAt: toolStartedAt, finishedAt: new Date().toISOString(),
        };
        eventBus.emit(MAIN_AGENT_TOOL_RESULT_EVENT, {
          conversationId, callId: toolCall.id, questionId: question?.questionId,
          name: toolCall.function.name, result, success: response.success,
        });
        const outcome = response.success ? 'success' : response.code === 'ASK_USER_CANCELLED' ? 'aborted' : 'failed';
        batchResults.push({ callId: toolCall.id, status: outcome });
        return { toolCall, status: outcome };
      }

      if (isDelegatedExecutor) {
        // 任务发起时刻（本地时间，不带时区）：失败路径（abort 未启动 / catch 异常）startAt 的真实来源，
        // 与正常路径 executor-agent runDelegatedTask 入口 taskStartedAt 语义一致。
        const delegatedTaskStartedAt = formatCurrentDateTime();
        // 委派给 ExecutorAgent
        // 过程数据显示链路 = executor-task-record-store 内存记录 + executor:record-signal
        //   渲染信号 + executor:get-task-record 增量拉取；批次末落库 tool 消息承载最终结果。

        // executor 任务记录会话创建（abort 检查前——未启动即中止分支
        //   亦需 markTerminal('aborted') 收敛）；modelMessages 将被 runDelegatedTask 经
        //   adoptMessages 领养为 runtimeMessages（同一数组引用，真实视图与模型上下文共享）。
        const recordSession = beginExecutorTaskRecord({
          conversationId,
          delegateCallId: toolCall.id,
          taskId,
          messageId: assistantMessageId,
          taskName: toolCall.input!.taskName,
        });

        // 协议文件与任务交付物分开存放。
        const conversationDir = resolveConversationDir(conversationId);
        const taskWorkspaceDir = resolveTaskWorkspaceDir(conversationId, toolCall.id);

        // 出口①：未启动即中止——失败消息化随批次末 insertMessages 入库
        //   落位说明：按语义锚点落位（runDelegatedTask 实质启动前、闭包作用域内）。
        //   本出口无表补偿写（零读写）。
        if (options.signal?.aborted) {
          const failureResult = buildDelegatedTaskFailureResult(undefined, true, delegatedTaskStartedAt);
          const failureResultText = stringifyDelegatedTaskResultForMainAgent(failureResult);
          const toolFinishedAt = new Date().toISOString();
          slotResults[slotIndex] = {
            toolCallId: toolCall.id,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
            result: failureResultText,
            isError: true,
            startedAt: toolStartedAt,
            finishedAt: toolFinishedAt,
          };
          // 未启动即中止 → 记录会话终态收敛（aborted；records 仅含创建信号）
          recordSession.markTerminal('aborted', failureResultText);
          batchResults.push({ callId: toolCall.id, status: 'aborted' });
          return { toolCall, status: 'aborted' as const };
        }

        // abort 顺序：init 快照发送位于 abort 检查之后——
        //   未启动即中止时不发出 init 快照；
        //   任务真正启动（闭包首个 await 前）即同步发出，前端任务卡片立即出现。

        // 任务级隔离停止：任务级 AbortController（会话级取消经手工桥接传导至此——
        //   同上方 titleController/onSessionAbort 模式，不引入 AbortSignal.any）；
        //   注册表登记后 stopExecutorTask 可按 (conversationId, toolCall.id) 精确停止单个任务，
        //   不影响同批其他并发任务；整体执行收尾不在本层触发——由 executor:stop-task IPC
        //   按“本会话剩余 running 任务数归零”统一判定并走会话级终态通道。
        const taskStopController = new AbortController();
        registerTaskStopController(conversationId, toolCall.id, taskStopController);
        const onSessionAbort = () =>
          taskStopController.abort(options.signal?.reason ?? new Error(ERR_ABORTED));
        options.signal?.addEventListener('abort', onSessionAbort, { once: true });

        try {
          await mkdir(conversationDir, { recursive: true });
          await mkdir(taskWorkspaceDir, { recursive: true });

          // 执行委派任务
          // taskWorkspaceDir 通过 RunDelegatedTaskOptions 顶层字段传入；
          // runDir 为 run_shell / run_with_python 未传 run_dir 时的默认目录。
          const execResult = await runDelegatedTask({
            assistantConfig: options.assistantConfig,
            // 六键 run 快照透传 executor（运行期读快照，不直读全局）
            runtimeSettingsSnapshot: options.runtimeSettingsSnapshot,
            rawArguments: toolCall.function.arguments,
            parsedInput: toolCall.input,
            conversationId,
            taskId,
            taskWorkspaceDir,
            signal: taskStopController.signal,
            currentUploadedFiles: uploadedFiles.map((file) => ({
              name: file.name,
              absolutePath: resolveStoragePath(file.storageKey),
              contentType: file.contentType,
              size: file.size,
            })),
            toolContext: {
              conversationId,
              executionTarget: options.executionTarget,
              runDir: conversationDir,
              // 视觉配置 run 快照随工具上下文贯通（executeToolCall 签名通道）：
              // inspect_media 工具体与 executor-registry 执行层拦截读快照；
              // 值守后台 run 期间不直读全局（缺省回落全局仅限诊断直调场景）
              visionModelConfig: options.visionModelConfig,
              visionEnabled: options.runtimeSettingsSnapshot.visionEnabled,
              // 主模型三键 run 快照随工具上下文贯通：run_with_python 的前置就绪判定读该快照
              // （来源＝会话绑定方案解析结果，不读全局运行时键）
              mainModelConfig: options.modelConfig,
            },
            // 记录会话随 options 传入（executor 循环领养 modelMessages
            //   作为 runtimeMessages）；onTurnEnd=轮收口回调（草稿 seal 用 executor 任务级
            //   reasoning 权威全文，tool-progress 进度文本不进思考条目）
            recordSession,
            onTurnEnd: (turnInfo) => {
              recordSession.sealThinkingTurn(turnInfo.reasoning);
            },
            // 委派任务重试复位：底层模型调用重试边界触发，
            //   四个累积器复位到任务起点基线（前缀去重逻辑跨 attempt 失效，
//   attempt-1 已累积增量必须显式清空，否则渲染端内容双份累积）
            onStreamRetry: () => {
              // 重试复位 → 已产生的思考草稿 seal 保留（不清除），新 attempt 另起新草稿（不与 attempt-1 双份累积）
              recordSession.resetThinkingDraft();
            },
            onThinking: (text, info) => {
              // executor 任务级思考增量 → 记录草稿（仅 type='thinking'；
              //   tool-progress 进度文本显式过滤——工具信息一律来自结构化 onToolCall/onToolResult 回调，
              //   从数据源头杜绝进度文本冒充思考）
              if (info?.type === 'thinking') {
                recordSession.appendThinkingDelta(text);
              }
            },
            // ：onToolCall / onToolResult 接收子智能体工具的真实 callId（executor-agent.ts 已透传），
            //   直写内存快照（conversationId→toolCall.id→callId 三键精确定位）+六字段信号
            // 工具开始 → 记录条目 running（argsPreview 截断构造）
            onToolCall: (toolName, args, callId) => {
              recordSession.beginToolCall({ callId, name: toolName, args });
            },
            // 工具结束 → 记录条目终态 + resultPreview（幂等守卫在 store 内部）
            onToolResult: (toolName, success, message, callId) => {
              recordSession.endToolCall({ callId, success, message });
            },
          });

          taskStopController.signal.throwIfAborted();
          const toolResultContent = stringifyDelegatedTaskResultForMainAgent(execResult);
          const toolFinishedAt = new Date().toISOString();
          // 任务终态标记（execResult.success → completed / failed；
          //   草稿强制 seal、running 工具条目收敛、records 冻结、终态信号立即冲刷）
          recordSession.markTerminal(execResult.success ? 'completed' : 'failed', toolResultContent);

          eventBus.emit(MAIN_AGENT_TOOL_RESULT_EVENT, {
            conversationId,
            callId: toolCall.id,
            name: toolCall.function.name,
            result: toolResultContent,
            success: execResult.success,
          });

          slotResults[slotIndex] = {
            toolCallId: toolCall.id,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
            result: toolResultContent,
            isError: !execResult.success,
            startedAt: toolStartedAt,
            finishedAt: toolFinishedAt,
          };
          batchResults.push({
            callId: toolCall.id,
            status: execResult.success ? 'success' : 'failed',
          });
          return { toolCall, status: 'success' as const };
        } catch (error) {
          // catch 内中止不上抛中止错误——中止与非中止失败统一走下方失败消息化路径
          //   （不 throw——单个任务失败不阻塞其他任务）

          const failureResult = buildDelegatedTaskFailureResult(
            error,
            Boolean(taskStopController.signal.aborted),
            delegatedTaskStartedAt,
          );
          const failureResultText = stringifyDelegatedTaskResultForMainAgent(failureResult);
          const toolFinishedAt = new Date().toISOString();

          // 中止 → aborted；其余失败 → failed（草稿强制 seal、running 工具条目 → failed）
          recordSession.markTerminal(taskStopController.signal.aborted ? 'aborted' : 'failed', failureResultText);


          eventBus.emit(MAIN_AGENT_TOOL_RESULT_EVENT, {
            conversationId,
            callId: toolCall.id,
            name: toolCall.function.name,
            result: failureResultText,
            success: false,
          });

          slotResults[slotIndex] = {
            toolCallId: toolCall.id,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
            result: failureResultText,
            isError: true,
            startedAt: toolStartedAt,
            finishedAt: toolFinishedAt,
          };
          batchResults.push({
            callId: toolCall.id,
            status: taskStopController.signal.aborted ? 'aborted' : 'failed',
          });
          // 单项异常由任务结果呈现，chat:error 会终止整个会话的运行态。
          return { toolCall, status: 'failed' as const };
        } finally {
// 任务级隔离停止生命周期：任务收敛（成功收口 / catch 收口 / 异常上抛均经此公共路径）——
          //   移除会话级桥接 listener（{once:true} 已触发时 removeEventListener 为幂等 no-op）
          //   + 注销任务级停止注册表条目（防 Map 泄漏；注销后 stopExecutorTask 经双防线校验天然幂等）
          options.signal?.removeEventListener('abort', onSessionAbort);
          unregisterTaskStopController(conversationId, toolCall.id);
        }
      } else if (toolCall.function.name === MAIN_SEND_EMAIL_TOOL_NAME) {
        // 主智能体 send_email 独立直接工具分支（值守回执唯一发送通道，单轨）。
        //   位置：query_skill 分支之后、read_file/fs_* 直接工具分支之前；
//   executeSendEmailTool 入口完成（同 executor-registry.ts inspect_media 方式）；
        //   声明层可见性由 buildMainTools() 按值守运行态 isWatchRuntimeRunning() 条件追加
        //   （prompt.ts，声明层与执行层同一判定源）。
//   不进 executeToolCall——EXECUTOR_TOOLS 仅面向执行子智能体（查不到返回
        //   TOOL_NOT_FOUND）；也不注册进 EXECUTOR_TOOLS（避免暴露给执行子智能体）。
        //   发送失败返回 success=false（不抛错），供主智能体按工具 description 第 4 条自主重试。
        let sendEmailResult: ToolResult;
        try {
          sendEmailResult = await executeSendEmailTool(toolCall.function.arguments, {
            conversationId,
            runDir: resolveConversationDir(conversationId),
            signal: options.signal,
            // 值守指令上下文直传执行体（本地 chat:send 路径为 undefined，
            // In-Reply-To 不补全，行为不变）
            watchCommandContext: options.watchCommandContext,
          });
        } catch (error) {
          sendEmailResult = buildToolResult({
            success: false,
            code: 'TOOL_EXECUTION_EXCEPTION',
            message: ensureErrorMessage(error),
          });
        }
        const sendEmailResultText = stringifyToolResult(sendEmailResult);
        const sendEmailFinishedAt = new Date().toISOString();
        eventBus.emit(MAIN_AGENT_TOOL_RESULT_EVENT, {
          conversationId,
          callId: toolCall.id,
          name: toolCall.function.name,
          result: sendEmailResultText,
          success: sendEmailResult.success,
        });
        slotResults[slotIndex] = {
          toolCallId: toolCall.id,
          name: toolCall.function.name,
          arguments: toolCall.function.arguments,
          result: sendEmailResultText,
          isError: !sendEmailResult.success,
          startedAt: toolStartedAt,
          finishedAt: sendEmailFinishedAt,
        };
        batchResults.push({
          callId: toolCall.id,
          status: sendEmailResult.success ? 'success' : 'failed',
        });
        return {
          toolCall,
          status: sendEmailResult.success ? ('success' as const) : ('failed' as const),
        };
      } else if (
        toolCall.function.name === MAIN_MEMORY_RECORD_TOOL_NAME ||
        toolCall.function.name === MAIN_MEMORY_QUERY_TOOL_NAME ||
        toolCall.function.name === MAIN_MEMORY_DELETE_TOOL_NAME
      ) {
       
        const memoryToolResult = executeMemoryTool(toolCall.function.name, toolCall.function.arguments, {
          conversationId,
          projectId: options.executionTarget?.projectId,
        });
        const memoryToolResultText = stringifyToolResult(memoryToolResult);
        const memoryToolFinishedAt = new Date().toISOString();


        eventBus.emit(MAIN_AGENT_TOOL_RESULT_EVENT, {
          conversationId,
          callId: toolCall.id,
          name: toolCall.function.name,
          result: memoryToolResultText,
          success: memoryToolResult.success,
        });
       
        slotResults[slotIndex] = {
          toolCallId: toolCall.id,
          name: toolCall.function.name,
          arguments: toolCall.function.arguments,
          result: memoryToolResultText,
          isError: !memoryToolResult.success,
          startedAt: toolStartedAt,
          finishedAt: memoryToolFinishedAt,
        };
        batchResults.push({
          callId: toolCall.id,
          status: memoryToolResult.success ? 'success' : 'failed',
        });
        return {
          toolCall,
          status: memoryToolResult.success ? ('success' as const) : ('failed' as const),
        };
      } else {
        // 未知工具调用 → 返回错误
        const errorMsg = `未知工具调用：${toolCall.function.name}`;
        slotResults[slotIndex] = {
          toolCallId: toolCall.id,
          name: toolCall.function.name,
          arguments: '',
          result: JSON.stringify({ success: false, message: errorMsg }),
          isError: true,
          startedAt: toolStartedAt,
          finishedAt: new Date().toISOString(),
        };
        batchResults.push({ callId: toolCall.id, status: 'failed' });
        return { toolCall, status: 'failed' as const };

      }
    })());

// 并行等待全部任务收尾：
    //   下方批次收口（tool.batch.completed → 全中止判定 → insertMessages → TOOL_MESSAGE_CREATED）
    //   自此全部位于 allSettled 之后执行，批次消息时序语义与 :968-1038 一致。
    const settled = await Promise.allSettled(toolCallTasks);

    let rejectedSlot = false;
    let rejectedReason:unknown;
    // Every persisted assistant declaration must be paired even if admission/setup/final persistence fails.
    // Siblings have really settled; this only records uncertainty, and never starts or replays a tool.
    for (let index=0;index<settled.length;index++) {
      const result=settled[index];
      if(result.status !== 'rejected') continue;
      if(!rejectedSlot) rejectedReason=result.reason;
      rejectedSlot=true;
      const toolCall=executionCalls[index];
      if(slotResults[index] || !toolCall.id) continue;
      const finishedAt=new Date().toISOString();
      const failure=stringifyDelegatedTaskResultForMainAgent(buildToolResult({success:false,
        code:'DELEGATED_TASK_RUNTIME_UNCONFIRMED',
        message:'任务运行记录未能确认，当前执行已中断。已发生的操作或文件需核实，未自动重试。',data:{}}));
      slotResults[index]={toolCallId:toolCall.id,name:toolCall.function.name,
        arguments:toolCall.function.arguments,result:failure,isError:true,startedAt:toolCallTurnStartedAt,finishedAt};
      batchResults.push({callId:toolCall.id,status:'failed'});
    }

    // ============================================================
    // 批次收口（batch settle point）：全中止批次先落库再 throw，顺序为
    //   tool.batch.completed 批次事件 emit → insertMessages 单事务 → seq 批次末统一采样
    //   → TOOL_MESSAGE_CREATED 逐条 emit → 全中止判定 throw → deleteRunningAssistantMessage
    //   （批次事件先于全中止 throw 发送，含全中止批次）
    // ============================================================

// 批次整体完成事件 tool.batch.completed
    //   时序=先于全中止 throw（含全中止批次也先发事件，前端兜底收口残余 loading 快照）
    eventBus.emit(TOOL_BATCH_COMPLETED_EVENT, {
      conversationId,
      toolCallIds: executionCalls.map((toolCall) => toolCall.id),
    });

    // 批次末单事务落库：仅全部 tool 消息——assistant 声明已在
    //   执行委派前同 id 幂等落库，此处不重复插入（insertMessages
    //   只对 tool 消息连号取号，取号基点=已落库 assistant 行 seq 之后，顺序保持 assistant→tool）；
    //   seq 事务内一次取号连号、created_at 同值（insertMessages 入口）
    // 原始调用 ID 仅回传一次，不能把任务卡 ID 作为工具调用 ID 发送给模型。
    const pending = groups.map(({ call, offset, count }) => {
      const payload = call.function.name === 'delegate_executor'
        ? mergeDelegation(call, slotResults.slice(offset, offset + count))
        : slotResults[offset];
      return { role: 'tool' as const, payload };
    });
    // 模型续接必须按原始调用逐一配对。未执行项只回传给模型，不写入会话与任务记录。
    for (const [index, call] of filteredToolCalls.entries()) {
      const content = questionCall && call !== questionCall
        ? JSON.stringify({ success: false, code: 'NOT_EXECUTED', message: '同轮有提问，本次调用未执行。请根据用户答复重新决策。' })
        : pending[questionCall ? 0 : index].payload.result;
      turnMessages.push({ role: 'tool', tool_call_id: call.id, content });
    }
    const pairedMessages = insertMessages({ conversationId, messages: pending });

// seq 批次末统一采样；空数组防御：全部 toolCall 无 id 被过滤、
    //   闭包全 skipped 的极值下回退 assistantPersistSeq（即本轮已落库最大 seq，语义正确）
    contextCompressionMaxMessageSeq = pairedMessages.length > 0
      ? pairedMessages[pairedMessages.length - 1].seq
      : assistantPersistSeq;

// TOOL_MESSAGE_CREATED 批次末统一 emit：载荷从 insertMessages 返回记录构造，
    //   结构与成功/失败路径一致（前端 useChat 消费不变）；
    //   isDelegatedExecutor 按工具名重推导（未知工具分支为 false）
    for (const pairedMessage of pairedMessages.flatMap(expandDelegationRecord)) {
      const toolPayload = pairedMessage.payload as {
        toolCallId: string;
        name: string;
        arguments: string;
        result: string;
        isError: boolean;
        startedAt: string;
        finishedAt: string;
      };
      eventBus.emit(TOOL_MESSAGE_CREATED_EVENT, {
        conversationId,
        message: {
          id: pairedMessage.id,
          role: 'tool',
          content: toolPayload.result,
          // 批次稳定次序键：pairedMessages 元素含逐条 seq（insertMessages 返回），
          //   事件载荷透传供前端 time 相同时的排序依据
          seq: pairedMessage.seq,
          toolCall: {
            callId: toolPayload.toolCallId,
            name: toolPayload.name,
            arguments: toolPayload.arguments,
            result: toolPayload.result,
            status: toolPayload.isError ? ('error' as const) : ('success' as const),
            startedAt: toolPayload.startedAt,
            finishedAt: toolPayload.finishedAt,
            isError: toolPayload.isError,
            isDelegatedExecutor: toolPayload.name === 'delegate_executor',
          },
          status: toolPayload.isError ? ('error' as const) : ('success' as const),
          createdAt: pairedMessage.createdAt,
          source: 'executor' as const,
        },
      });
    }

    // 批次收口统一清除执行中工具占位——位于下方全部 throw 出口
    //   （rejectedSlot / 全中止判定 / signal.aborted 守卫）之前，正常与异常批次路径必经；
    //   此时 tool 消息已落库并经 TOOL_MESSAGE_CREATED 推送真实终态，占位使命完成。
    //   幂等 clear：与 runMainAgent finally 的 deleteRunningAssistantMessage 兜底重复执行无害。
    clearRunningToolPlaceholders(conversationId);

    if (rejectedSlot) throw rejectedReason;

    // 全中止判定（位于 TOOL_MESSAGE_CREATED emit 之后）：批内全部 aborted → 批次消息已单事务落库
    //   并推送真实 tool 消息后，再中止本轮（throw 走 runMainAgent catch 的 signal.aborted
    //   分支 → chat:aborted；渲染端时序=TOOL_MESSAGE_CREATED 终态消息 → chat:aborted 归一化，兼容）
    if (batchResults.length > 0 && batchResults.every((result) => result.status === 'aborted')) {
      throw new Error(ERR_ABORTED);
    }

    // signal.aborted 守卫（防取消任务后 loading 不停止）——
    //   取消发生在“委派任务已启动后”时，任务级 catch 将中止失败统一记为 'failed'，
    //   上方全中止判定（every aborted）不命中，否则会继续新建 running 消息(status='loading')
    //   并 emit ASSISTANT_MESSAGE_STARTED——该事件晚于 chat:aborted 到达渲染层且此后再无
    //   任何终态事件收口，导致取消后 loading 永久卡死。
    //   守卫位置约束（不得提前）：必须位于 insertMessages 批次落库与 TOOL_MESSAGE_CREATED
    //   推送之后（保证中止批次 tool 消息照常落库）、deleteRunningAssistantMessage
    //   与新一轮 started 之前；throw 走既有 catch 的 signal.aborted 分支——aborted 终态已由
    //   ipc-handlers chat:abort → MAIN_AGENT_ABORTED_EVENT 先行发出，此处不再发任何事件。
    if (options.signal?.aborted) {
      throw new Error(ERR_ABORTED);
    }

    // running map 删除位于批次末（批次期间存活=中途重开会话可见 assistant 消息）
    deleteRunningAssistantMessage(conversationId);

    assistantMessageId = uuidv4();
// 分时机落库：新一轮 assistant 行演进状态随 assistantMessageId 重建同步重置。
    assistantPersistSeq = null;
    assistantRowPersisted = false;
    assistantPersistedAt = undefined;
    setRunningAssistantMessage(conversationId, {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      thinking: '',
      //   会话切换时 getRunningAssistantMessage 返回的消息含 segments: [] 字段，
      //   前端 ChatMessageContent 优先使用 message.segments（仅无 segments 旧数据走其私有 buildLegacySegments 兜底）
      segments: [],
      toolCalls: [],
      status: 'loading',
      createdAt: new Date().toISOString(),
    });
    eventBus.emit(ASSISTANT_MESSAGE_STARTED_EVENT, {
      conversationId,
      message: {
        id: assistantMessageId,
        role: 'assistant',
        content: '',
        thinking: '',
        toolCalls: [],
        status: 'loading' as const,
        createdAt: getRunningAssistantMessage(conversationId)?.createdAt ?? new Date().toISOString(),
      },
    });
  }

  // 9. 写入 assistant 消息到 SQLite
// assistantMessageId 已在步骤 3 提前生成并初始化 runningAssistantMessages
  //   直接复用同一个 ID 落库，保证前端 running 状态和落库后状态对应同一消息
// 从 runningAssistantMessages 读取累积的 segments 写入 payload
  //   持久化分段结构到 messages.payload_json，历史消息读取时
  //   listRendererMessages 能直接返回 segments[]，仅存量旧消息在渲染端走私有 buildLegacySegments 兜底
  const runningFinal = getRunningAssistantMessage(conversationId);
  // 思考过程以 running 的累积值为准：重试场景 running 保留了此前 attempt 的思考并继续累积，
  //   fullThinking（streamResult.reasoning）仅为最后一次 attempt 的思考。
  const finalThinking = runningFinal?.thinking || fullThinking;
  const assistantMessage = insertMessage({
    conversationId,
    id: assistantMessageId,
// 分时机落库：行已落库时显式传钉死 seq/createdAt——同 id 原位覆盖
    //   零漂移（不依赖自动取号的删旧插新路径）；未落库时缺省自动取号（防御路径兜底）。
    ...(assistantRowPersisted && assistantPersistSeq !== null
      ? {
          seq: assistantPersistSeq,
          ...(assistantPersistedAt ? { createdAt: assistantPersistedAt } : {}),
        }
      : {}),
    role: 'assistant',
    payload: {
      content: fullContent,
      thinking: finalThinking || undefined,
// 持久化分段结构
      //   仅在 segments 非空时写入；undefined 时 payload_json 不会包含此字段
      segments: Array.isArray(runningFinal?.segments) && runningFinal.segments.length > 0
        ? runningFinal.segments.map((segment) => ({ ...segment }))
        : undefined,
    },
  });
  eventBus.emit(ASSISTANT_MESSAGE_DONE_EVENT, {
    conversationId,
    message: {
      id: assistantMessage.id,
      role: 'assistant',
      content: fullContent,
      thinking: finalThinking || '',
      toolCalls: [],
      status: 'success' as const,
      createdAt: assistantMessage.createdAt,
    },
  });
  contextCompressionMaxMessageSeq = assistantMessage.seq;
  contextCompressionMessages = [
    ...turnMessages,
    {
      role: 'assistant',
      content: fullContent || null,
// 压缩最终轮思考回填：
      ...(finalThinking
        ? ({ reasoning_content: finalThinking } as { reasoning_content?: string })
        : {}),
    },
  ];
// 落库完成后从 runningAssistantMessages 移除
  //   之后 conv:get-messages 直接从 messages 表读取该消息
  deleteRunningAssistantMessage(conversationId);

  // 10. 更新对话
  touchConversation(conversationId);

  // 11. 发送 done 事件
  const durationMs = Date.now() - startTime;
  eventBus.emit(MAIN_AGENT_DONE_EVENT, {
    conversationId,
    messageId: assistantMessageId,
    durationMs,
  });

  // 12. 对话后处理：标题生成和上下文压缩均异步非阻塞
  schedulePostProcessing(true);

    return {
      conversationId,
      content: fullContent,
      messageId: assistantMessageId,
      durationMs,
    };
  } catch (error) {
    const modelApiAbortError = isModelApiAbortError(error);

    // 取消判定优先于 modelApiAbortError（取消与 API 错误竞态）——已取消
    //   （options.signal.aborted=true）时一律按取消处理，不发任何 MODEL_API_ERROR/
    //   UNKNOWN_ERROR 事件（取消提示已由 chat:abort → MAIN_AGENT_ABORTED_EVENT 先行时序 +
    //   渲染层归一化气泡单独承担），杜绝取消瞬间恰逢 ModelApiAbortError（重试耗尽/
    //   探查降级链失败竞态）时的双弹；仅失败（非取消）场景保留既有错误面——
    //   ModelApiAbortError（含探查两级失败）仍发 MODEL_API_ERROR，其余仍发 UNKNOWN_ERROR。
    if (options.signal?.aborted) {
      schedulePostProcessing(false);
      // aborted 事件已由 ipc-handlers chat:abort → MAIN_AGENT_ABORTED_EVENT 发出
    } else if (modelApiAbortError) {
      // 模型 API 致命错误（重试耗尽/探查降级链两级失败后），写入持久日志并发出 error 事件；
      //   400（内容不可恢复）已由 model-retry 收敛为不可重试错误并进入本分支，报错提示要求查看日志
      writeModelApiErrorLog(conversationId, error);
      eventBus.emit(MAIN_AGENT_ERROR_EVENT, {
        conversationId,
        error: `${ensureErrorMessage(error)}（请查看日志：${resolveMainLogFilePath()}）`,
        errorType: 'MODEL_API_ERROR',
      });
    } else {
      eventBus.emit(MAIN_AGENT_ERROR_EVENT, {
        conversationId,
        error: ensureErrorMessage(error),
        errorType: 'UNKNOWN_ERROR',
      });
    }

    throw error;
  } finally {
// 适配器实例随对话轮结束释放（幂等）——
    //   排队残留上报后清空、回调注册表注销、close 后任何操作成员 → terminal 错误；
    //   标题/压缩/视觉三辅助链路直调 openai-client 不经适配器，close 清单不含它们
    //   （降级链两级均失败时 adapter 尚为 null——?. 跳过，无实例可释放）
    adapter?.close();
    deleteRunningAssistantMessage(conversationId);
  }
}
