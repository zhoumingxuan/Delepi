/**
 * useChat Hook
 * IPC事件订阅 + 消息状态管理 + 流式更新
 *
 * 消息流：用户输入 → IPC chat:send → IPC事件回调
 *   (onThinking / onChunk / onToolCall / onToolResult / onDone / onError / onTitle)
 *   → 更新消息状态 → React 重渲染
 *
 * executor 任务显示链路（记录信号订阅/轻量查询/状态投影）由
 *   useExecutorTaskRecords 承载（executor:record-signal + executor:get-task-record 链路）；
 *   本 hook 负责主智能体消息链路（chunk/thinking/tool-call/tool-result/done/error/
 *   aborted/conv:updated 等订阅与多会话运行态存储）。
 *
 * 适配层：
 * - 本地乐观插入 user message（status='local'）+ chat:user-message-created 替换
 * - assistant 三态事件（started/done）→ 按 id upsert
 * - cancel/abort 归一化（markRunningMessagesAbortedInList）+ chat:aborted 事件统一归一化
 * - 发送四重守卫（hasText/pendingConversationSend/isConversationSending/
 *         isConversationRunning）
 * - 空泡过滤（渲染侧 isEmptyAssistantBubble 判定）
 * - 切换会话清理（stickToBottomRef=true + setShowScrollToBottom(false)）
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToolCallInfo } from '../components/ToolCallCard';
import type { AssistantMessageSegment } from '../lib/message-filter';
import { createThinkingEventMerger } from '../lib/thinking-event-merger';
import { IPC_CHAT, IPC_CONV } from '@shared/ipc-channels';
import type { ChatAttachment } from '@shared/types/chat';
import type { ModelProfile } from '@shared/types/config';
import type {
  ConversationCleanupOptions,
  ConversationCleanupResult,
} from '@shared/types/conversation-cleanup';

// ============================================================
// 模块级常量
// ============================================================

/** A 通道错误事件与 B 通道调用拒绝的配对去重窗口（同一失败两通道间隔为毫秒~秒级） */
const CHAT_ERROR_DEDUP_WINDOW_MS = 10_000;
/** 去重记录环形容量（多会话并发场景保留最近 N 条，按会话过滤） */
const CHAT_ERROR_DEDUP_MAX_ENTRIES = 8;

// ============================================================
// 类型定义
// ============================================================

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  thinking?: string;
  /** executor 进度段文本（由 lastContent 切分而来）：完成态工具调用块渲染用 */
  progress?: string;
  /**
    * 历史消息附件回显：user 消息携带的附件元数据列表
    * - 来源 1：本地乐观插入时由 attachments: SendAttachment[] 直接填入（从 useFileUpload.pendingFiles）
    * - 来源 2：后端 chat:user-message-created 事件回传（从 payload.attachments 还原）
    * - 来源 3：conv:get-messages 从 SQLite messages 表读出（由 listRendererMessages 填入）
    * - 仅 user 角色可能有附件
    * - assistant/tool 角色此字段为 undefined
    */
  attachments?: ChatAttachment[];
  toolCalls?: ToolCallInfo[];
  toolCall?: ToolCallInfo;
  /**
   * Assistant 消息 segments 二元结构
   * ）
   * - 旧数据无 segments 字段时由 ChatMessageContent 私有 buildLegacySegments(thinking, toolCalls) 兜底
   * - 渲染时由 ChatMessageContent 用 segments.map 替代直接 thinking + toolCalls.map
   */
  segments?: AssistantMessageSegment[];
  /**
    * 消息来源标识（向后兼容旧数据无此字段默认 'main'）
    * - 'main': 主智能体（向后兼容默认）
    * - 'executor': 执行子智能体（由 executor-record-messages 构造的虚拟消息显式标识）
    */
  source?: 'main' | 'executor';
  /** 持久化稳定次序键（messages.seq，同批 created_at 同值时排序依据） */
  seq?: number;
  status: 'local' | 'loading' | 'success' | 'error' | 'abort';
  createdAt: string;
}

// IPC 回读会复制消息及其子项。只复用内容完全相同的普通数据，其他类型直接采用新快照。
function sameMessageData(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= 20 || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length &&
      a.every((item, i) => sameMessageData(item, b[i], depth + 1));
  }
  if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && sameMessageData(Reflect.get(a, key), Reflect.get(b, key), depth + 1));
}

function reuseMessages(previous: ChatMessage[], incoming: ChatMessage[]) {
  let changed = previous.length !== incoming.length;
  const messages = incoming.map((message, i) => {
    if (sameMessageData(previous[i], message)) return previous[i];
    changed = true;
    return message;
  });
  return changed ? messages : previous;
}

/**
 * 文件上传发送附件参数（useChat.sendMessage 第二参数）
 * ）
 * - 必填字段：name / size / contentType / storageKey（来自 file:upload 返回的 ChatUploadedFile）
 * - 可选 id：用于与主进程 ChatUploadedFile.id 关联
 *
 * 与 ChatSendFileInput 的差异：
 * - 不包含 data 字段（已通过 file:upload 独立通道落盘到 conversations/{id}/uploads/）
 * - storageKey 必填（旧 ChatSendFileInput 中 storageKey 是可选）
 */
export interface SendAttachment {
  id?: string;
  name: string;
  size: number;
  contentType: string;
  storageKey: string;
}

export interface ConversationListItem {
  id: string;
  projectId: string | null;
  projectName: string | null;
  title: string;
  isRunning: boolean;
  awaitingAnswer?: boolean;
  createdAt: string;
  updatedAt: string;
}

function readHistory(filter: string) {
  return window.electronAPI.conversations.list(filter === 'none' ? null : filter || undefined);
}

function inHistory(item: ConversationListItem, filter: string) {
  return !filter || (item.projectId ?? 'none') === filter;
}


/** 新建对话前置检查结果（conv:create-precheck）：全局变量为空时需用户选择方案 */
export interface NewConversationCreatePrecheck {
  /** true=全局变量为空，需用户选择方案；false=保持现状直接创建 */
  needsProfileSelection: boolean;
  /** 当前全部模型配置方案（供弹框选择） */
  profiles: ModelProfile[];
}

/**
 * conv 组创建扩展 API 局部类型：preload 已暴露 create(可带 modelProfileId) 与 createPrecheck，
 * electron.d.ts 类型墙未同步声明，沿用既有局部断言方式对接（同 ConfigDrawer/Sidebar）。
 */
type ConversationsCreateExt = typeof window.electronAPI.conversations & {
  createPrecheck: () => Promise<NewConversationCreatePrecheck>;
};

/**
 * 极简 message API 接口
 * 对齐 antd App.useApp() 返回的 message 静态方法
 * 仅声明所需 error 方法，避免整个 antd message 模块耦合到 useChat
 */
export interface UseChatMessageApi {
  error: (content: string) => void;
}

/**
 * useChat 接受的可选参数
 * - messageApi：antd App.useApp() 注入的 message 实例
 *   传入时：unsubError 走 messageApi.error 显示顶部 toast（antd 默认顶部居中）
 *   不传时：退回原 setError 行为（ChatShell 显示底部固定错误条）
 */
export interface UseChatOptions {
  messageApi?: UseChatMessageApi;
  projectsReady?: boolean;
}

// ============================================================
// IPC 事件载荷类型
// ============================================================

interface ChunkPayload {
  conversationId: string;
  content: string;
  delta: string;
  isThinking: boolean;
  /**
    * finishReason 字段(可选)
   * 由 openai-client.ts 在 finish_reason 变化时通过 onChunk 转发
   * useChat 据此判断 stream 终止原因:
   * - 'stop': 正常结束 → status='success'
   * - 'length': 长度限制截断 → status='success' 但 content 截断
   * - 'tool_calls': 工具调用 → 继续等 chat:tool-call + chat:done
   * - undefined/null: 流式过程中 → status='loading'
   */
  finishReason?: string | null;
  /**
   * 重试复位矫正标记（可选）：true = 本次载荷为基线全量覆盖（delta=''），
   * 渲染端据此整体覆盖目标消息 content，截断 attempt-1 残留增量
   */
  reset?: boolean;
}

// ============================================================
// chat:thinking 事件载荷定义
//   后端 main-agent.ts emit 含完整 thinking + segments（累积结果）
//   前端优先使用 data.segments 重建 message.segments，data.delta 仅作兜底
// ============================================================
interface ThinkingPayload {
  conversationId: string;
  delta?: string;                                // 兜底字段（向后兼容旧后端）
  thinking?: string;                             // 后端累积的完整思考文本
  segments?: AssistantMessageSegment[];          // 后端累积的完整分段
}

interface ToolCallPayload {
  conversationId: string;
  callId: string;
  questionId?: string;
  name: string;
  arguments: string;
  isDelegatedExecutor?: boolean;
}

interface ToolResultPayload {
  conversationId: string;
  callId: string;
  questionId?: string;
  name: string;
  result: string;
  success: boolean;
}

interface DonePayload {
  conversationId: string;
  messageId: string;
  durationMs: number;
}

interface ErrorPayload {
  conversationId: string;
  error: string;
  errorType: string;
}

/** 对话标题事件（首轮生成 source=generated / 自定义重命名 source=manual） */
interface TitlePayload {
  conversationId: string;
  title: string;
  source?: 'generated' | 'manual';
}

interface ConversationUpdatedPayload {
  conversation: ConversationListItem;
}

/**
 * 用户消息创建事件
 * 后端真实用户消息入库后推送，前端用此替换 status='local' 的本地乐观消息
 */
interface UserMessageCreatedPayload {
  conversationId: string;
  message: {
    id: string;
    role: 'user';
    content: string;
    status: 'success';
    createdAt: string;
  };
}

/**
 * Assistant 消息 started 事件
 * 后端开始生成 assistant 消息时推送，初始化 status='loading' 消息
 */
interface AssistantStartedPayload {
  conversationId: string;
  message: ChatMessage;
}

/**
 * Assistant 消息 done 事件
 * 流式结束：标记 status='success' 或 'error'
 */
interface AssistantDonePayload {
  conversationId: string;
  message: ChatMessage;
}

interface ToolMessageCreatedPayload {
  conversationId: string;
  message: ChatMessage;
}

/**
 * 对话被中止事件
 * 触发 markRunningMessagesAbortedInList 归一化
 */
interface AbortedPayload {
  conversationId: string;
  reason?: string;
}

/**
 * 批次完成事件载荷
 * 后端批次收口块在全中止判定之前推送（含全中止批次），
 * 前端按 toolCallIds 收口 running 快照（isError → failed / 否则 completed）
 */
interface ToolBatchCompletedPayload {
  conversationId: string;
  toolCallIds: string[];
}

// ============================================================
// 工具函数
// ============================================================

let messageSeq = 0;
function nextMessageId(): string {
  messageSeq += 1;
  return `msg-${Date.now()}-${messageSeq}`;
}

/**
 * 构建本地乐观用户消息的展示文本
 * 输入 SendAttachment[]（来自 file:upload 已落盘的 ChatUploadedFile 元数据）
 *
 * 不将附件名拼到 content
 * 原因：
 * 1. 持久化 schema 已有 attachments 字段,ChatMessageContent 渲染器按 attachments 字段渲染附件清单
 * 2. 把附件名拼到 content 会导致 serverMsg 替换本地乐观 user 消息时,attachments 字段丢失 → 附件显示丢失
 * 3. attachments 字段独立渲染,content 只保留用户输入文本
 */
function buildLocalUserDisplayText(text: string, _attachments: SendAttachment[]): string {
  return text.trim();
}

/**
 * 渲染组装层 segments 元素级净化（与读库净化、渲染消费净化语义一致，
 * - null/非对象（含数组）元素丢弃
 * - type 非 reasoning/tool_call 的元素丢弃
 * - reasoning 段 text 非 string 归一为空字符串（保留该段，id 缺失时以索引兜底）
 * - tool_call 段保留原 toolCallId（ChatMessageContent 按 toolCallId 精确匹配 toolCalls，
 *   语义不变）；仅 toolCallId 缺失/非 string（确认无法与任何 toolCalls 项关联）时丢弃；
 *   结构合法但当前消息 toolCalls 尚未累积到该项时不丢弃——全量 segments 事件与
 *   chat:tool-call 事件到达顺序存在竞态，toolCalls 累积后渲染端即可按 toolCallId 命中
 */
function sanitizeSegmentsForRender(segments: unknown): AssistantMessageSegment[] {
  if (!Array.isArray(segments)) return [];
  const sanitized: AssistantMessageSegment[] = [];
  segments.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const segment = item as Record<string, unknown>;
    if (segment.type === 'reasoning') {
      const id =
        typeof segment.id === 'string' && segment.id ? segment.id : `segment-${index}`;
      const text = typeof segment.text === 'string' ? segment.text : '';
      sanitized.push({ id, type: 'reasoning', text });
      return;
    }
    if (segment.type === 'tool_call') {
      const toolCallId = segment.toolCallId;
      if (typeof toolCallId !== 'string' || toolCallId === '') return;
      const id =
        typeof segment.id === 'string' && segment.id ? segment.id : `segment-${index}`;
      sanitized.push({ id, type: 'tool_call', toolCallId });
    }
  });
  return sanitized;
}

function collectCompletedToolCallIds(messages: ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    const call = message.toolCall;
    if (message.role !== 'tool' || !call?.callId) continue;
    // 恢复会话时，待答问题可能复用早先的模型调用 ID，后到的结果必须更新当前占位。
    if (call.name === 'ask_user' && call.questionId && call.status === 'loading') ids.delete(call.callId);
    else ids.add(call.callId);
  }
  return ids;
}

function resolveActiveAssistantMessageId(messages: ChatMessage[]): string | null {
// 仅保留 loading assistant 判定
  const loadingAssistant = [...messages]
    .reverse()
    .find((message) => message.role === 'assistant' && message.status === 'loading');

  return loadingAssistant?.id ?? null;
}

// ============================================================
// 适配层辅助函数
// ============================================================

/**
 * 替换最近的 status='local' 用户消息为后端真实消息
 * - 若找到 local user：替换
 * - 若未找到 local user：追加（兜底）
 * @param messages 当前消息列表
 * @param serverMessage 服务端真实用户消息
 * @returns 替换后的消息列表
 */
export function replaceLatestLocalUserInList(
  messages: ChatMessage[],
  serverMessage: ChatMessage,
): ChatMessage[] {
  const next = [...messages];
  for (let index = next.length - 1; index >= 0; index -= 1) {
    if (next[index].role === 'user' && next[index].status === 'local') {
      next[index] = { ...serverMessage, status: 'success' };
      return next;
    }
  }
  return upsertMessageById(next, { ...serverMessage, status: 'success' });
}

/**
 * 按 id upsert 消息
 * 
 * - 若 message.id 已存在：合并更新（保持原 id 之外的所有字段被新值覆盖）
 * - 若不存在：追加
 * @param messages 当前消息列表
 * @param message 待 upsert 的消息
 * @returns upsert 后的消息列表
 */
export function upsertMessageById(
  messages: ChatMessage[],
  message: ChatMessage,
): ChatMessage[] {
  const index = messages.findIndex((m) => m.id === message.id);
  if (index === -1) {
    return [...messages, message];
  }
  const next = [...messages];
  next[index] = { ...next[index], ...message };
  return next;
}

/**
 * 将所有 status='loading' 消息批量改为 'abort'
 * 
 * - 非 tool 消息：status 直接改为 'abort'
 * - tool 消息：status 改为 'abort'，空 result 改为 '已取消。'，isError=true
 * @param messages 当前消息列表
 * @returns 归一化后的消息列表
 */
export function markRunningMessagesAbortedInList(
  messages: ChatMessage[],
): ChatMessage[] {
  return messages.map((m) => {
    if (m.status !== 'loading') return m;
    if (m.role === 'tool') {
      const finishedAt = new Date().toISOString();
      const hasResult = m.toolCall?.result && m.toolCall.result.trim().length > 0;
      return {
        ...m,
        status: 'abort' as const,
        toolCall: m.toolCall
          ? {
              ...m.toolCall,
              result: hasResult ? m.toolCall.result : '已取消。',
              isError: true,
              finishedAt,
              status: 'error' as const,
            }
          : undefined,
      };
    }
    return { ...m, status: 'abort' as const };
  });
}

// ============================================================
// Hook
// ============================================================

export function useChat(options?: UseChatOptions) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [streamingConversationIds, setStreamingConversationIds] = useState<Set<string>>(new Set());
  /**
   * 新建会话在途去重 ref（同步 ref，非渲染状态）。
   * conv:create 的 await 返回前为 true：同步拦截创建窗口内的重复建会话——双击“新建对话”
   * 产生孤儿会话的唯一防线（preload 与主进程 conv:create 均无去重，conversation.repo 无幂等约束）。
   * 渲染层不暴露 creatingConversation state：窗口期行为由“基准判定（createConversation 内）
   * ＋ 防线（flightKey / sendMessage 五重守卫 / 主进程并发拒绝）”承载。
   */
  const creatingConversationRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [filter, setFilter] = useState('');
  const historyScope = useRef('');
  const historyRequest = useRef(0);
  const switchingHistory = useRef(false);
  const projectsReady = options?.projectsReady ?? true;
  const [historyReady, setHistoryReady] = useState(false);
  // 空项目之间切换时 conversationId 不变，仍须区分发起创建和恢复的页面。
  const navigationRef = useRef(0);
  /**
   *  多会话隔离：单会话运行态（含流式中间态），挂在 useRef Map 中
   *   （不进 React 状态，避免整树重渲染）。所有会话的流式事件一律先写入该
   *   存储（单一事实源），活跃会话的 messages 状态只是该存储
   *   在当前 conversationId 上的实时投影（ChatArea/ChatShell 消费链零改动）。
   */
  interface ConversationRuntimeState {
    conversationId: string;                       // Map 键（与 conversations.id 同源）
    messages: ChatMessage[];                      // 该会话消息列表（含流式 assistant 与乐观 user）
    completedToolCallIds: Set<string>;            // 该会话已完成工具调用 ID（防重）
    assistantMessageId: string | null;            // 该会话流式目标 assistant 消息 ID（多会话职责由 entry 承载）
    conversationRunning: boolean;                 // 会话级运行标记
    lastActiveAt: number;                         // 最近事件/切回时间戳（LRU 依据）
    terminal: boolean;                            // 终态标记（done/error/aborted 已达）
    terminalAt: number;                           // 终态到达时间戳（延迟驱逐依据）
  }
  const conversationRuntimeStoreRef = useRef<Map<string, ConversationRuntimeState>>(new Map());
  /**
   * 消息加载过渡态：切换会话时显示 Spin，避免空白闪烁
   * 
   */
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const messageLoading = !!conversationId && loadingId === conversationId;

  const conversationIdRef = useRef<string | null>(null);
  const assistantMessageIdRef = useRef<string | null>(null);
// messageApi 通过 ref 持有，避开 useEffect 依赖
  //   ChatShell 顶层 AntApp.useApp() 注入，组件卸载前稳定不变
  const messageApiRef = useRef<UseChatMessageApi | undefined>(options?.messageApi);
  // 同步最新 messageApi 到 ref（允许外部动态更新）
  messageApiRef.current = options?.messageApi;

  // 同一发送可能先收到 IPC 拒绝，也可能先收到 chat:error。只合并同一会话的相同原因。
  const lastChatErrorEventsRef = useRef<Array<{ conversationId: string; message: string; at: number }>>([]);
  const reportChatError = useCallback((conversationId: string, raw: string) => {
    const message = raw.replace(/^Error invoking remote method ['"]chat:send['"]:\s*(?:Error:\s*)?/i, '').trim() || '对话出错';
    const reason = message.replace(/（请查看日志[：:][^）]*）\s*$/, '').trim();
    const history = lastChatErrorEventsRef.current;
    const now = Date.now();
    if (history.some(item => item.conversationId === conversationId && item.message === reason
      && now - item.at < CHAT_ERROR_DEDUP_WINDOW_MS)) return;
    history.unshift({ conversationId, message: reason, at: now });
    history.splice(CHAT_ERROR_DEDUP_MAX_ENTRIES);
    if (messageApiRef.current) messageApiRef.current.error(message);
    else if (conversationIdRef.current === conversationId) setError(message);
  }, []);

  // ============================================================
  // 200ms 节流 ref
  // 
  // ============================================================

  /**
   * 串行化序号：每次 loadConversationMessages 自增 1
   * 旧请求响应回来时若 loadSeq 不等于 conversationLoadSeqRef.current 则丢弃
   * 避免快速切换对话时旧请求覆盖新会话消息
   */
  const conversationLoadSeqRef = useRef(0);

  /**
   * 200ms 节流定时器
   * scheduleConversationNavigationReload 200ms 内合并多次 silent 重新加载会话列表的请求。
   */
  const scheduleConversationNavigationReloadTimeoutRef = useRef<number | null>(null);

   /**
    * 激活对账三重去重状态：
    * - fingerprint：上次对账触发时活跃会话的【主进程权威态】指纹（conversationId|isRunning|updatedAt，
    *   来源 conv:list 权威记录而非渲染层本地列表——权威比对可检测主进程权威态与本地态偏差并纠正）
    * - lastAt：上次对账触发时间戳（激活对账最小间隔 ≥2s 节流，同时节流权威探针 conv:list）
    * - inFlight：激活对账进行中标记（同一会话进行中的对账加载未完成不重复发起）
    */
  const activationReconcileStateRef = useRef({
    fingerprint: '',
    lastAt: 0,
    inFlight: false,
  });
  /**
   * 会话列表镜像 ref——激活监听闭包内读取最新列表（isRunning/updatedAt 指纹来源）
   *   渲染期同步模式同 messageApiRef，避免闭包过期
   */
  const conversationsRef = useRef<ConversationListItem[]>(conversations);
  /** 已被自定义标题(manual)更新过的会话集合——用于丢弃晚到的 generated 标题事件 */
  const manualRenamedConversationIdsRef = useRef<Set<string>>(new Set());
  conversationsRef.current = conversations;

  // ============================================================
  // 适配层状态
  // ============================================================

  /**
   * 守卫 2：是否在等待对话发送结果
   * 用于 sendMessage 前判断是否允许发起新发送（防重复点击）
   */
  const [pendingConversationSendIds, setPendingConversationSendIds] = useState<Set<string>>(new Set());
  const pendingSendRef = useRef<Set<string>>(new Set());
  /**
   * 取消后窗口内发送排队重发：取消待收口标记集合（按会话 ID 键控）。
   * abortChat 发起取消时记录：该会话此刻存在在途 chat:send promise（其 IPC resolve 要等
   * 主进程 runMainAgent 响应 abort 完整退出才返回，与取消同步清理 UI 之间构成
   * "UI 已恢复但 flightKey 未释放"窗口）。ChatShell 在 flightKey 命中且标记存在时把
   * 待发内容暂存排队，待前序 settle 后自动重发。前序 chat:send promise settle（含
   * ERR_ABORTED 抛错路径）时无论标记是否存在一律清理（防残留误排队）。
   */
  const cancelPendingSettleConversationIdsRef = useRef<Set<string>>(new Set());
  /** 取消待收口"可重发"通知订阅者（ChatShell 注册，参数=已收口会话 ID） */
  const cancelPendingSettleReissueListenersRef = useRef<Set<(conversationId: string) => void>>(new Set());
  /**
   * 守卫 3：正在发送的对话 ID 集合
   * 用于 sendMessage 前判断当前活跃会话是否在发送中
   */
  const [sendingConversationIds, setSendingConversationIds] = useState<Set<string>>(
    () => new Set(),
  );
  /**
   * 步骤 2：是否显示"滚动到底部"按钮
   * ChatArea 渲染此按钮；切换会话时由 switchConversation 归 false
   */
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  /**
    * 滚动收敛：打开/切换对话的贴底收敛信号（递增）。
   * ChatArea 监听该信号启动收敛事务；对静默重载二次提交 / 布局判定先行清标志鲁棒。
   * 初值 0：挂载时不触发。
   */
  const [scrollSettleTick, setScrollSettleTick] = useState(0);
  /**
   * 步骤 1：已完成（completed / failed / error）的工具调用 ID 集合
   * 切换会话时由 switchConversation 调 .clear() 清空
   */
  const completedToolCallIdsRef = useRef<Set<string>>(new Set());
  /**
   * 粘底滚动开关 ref（由 ChatShell 拥有并透传到 ChatArea）
   * 切换会话时由 switchConversation 重置为 true
   */
  const stickToBottomRef = useRef<boolean>(true);

/**
 * 流式投影节流：高频流式事件只 mutate store（单一事实源，零渲染），
 *   投影（setMessages）合并到 50ms 节流窗口执行；
 *   终态/低频事件仍即时投影（immediate 分支先吸收 pending 脏数据，无 stale）。
 *   间隔 50ms（观感 20fps + 主线程负载削减）。
 */
const STREAM_PROJECTION_INTERVAL_MS = 50;
const projectionDirtyRef = useRef(false);
const projectionTimerRef = useRef<number | null>(null);

  // ============================================================
  //  多会话隔离：运行态存储路由器 + 内存管理（三道闸门）
  // ============================================================

  /** 创建空运行态条目 */
  const createRuntimeState = useCallback(
    (conversationId: string): ConversationRuntimeState => ({
      conversationId,
      messages: [],
      completedToolCallIds: new Set<string>(),
      assistantMessageId: null,
      conversationRunning: false,
      lastActiveAt: Date.now(),
      terminal: false,
      terminalAt: 0,
    }),
    [],
  );

/** 取消 pending 节流（清脏 + 清定时器）；immediate 投影与会话切换前调用 */
const cancelPendingProjection = useCallback(() => {
  projectionDirtyRef.current = false;
  if (projectionTimerRef.current !== null) {
    window.clearTimeout(projectionTimerRef.current);
    projectionTimerRef.current = null;
  }
}, []);

/** flush：从 store 读活跃会话最新 entry 做快照式双投影（React 18+ 同步批处理=单次 render） */
const flushProjection = useCallback(() => {
  cancelPendingProjection();
  const activeId = conversationIdRef.current;
  const entry = activeId ? conversationRuntimeStoreRef.current.get(activeId) : undefined;
  if (entry) {
    setMessages(entry.messages);
  }
}, [cancelPendingProjection]);

/** 边沿触发节流：首个 deferred 事件启动 50ms 定时器；到点自动 flushProjection */
const scheduleProjection = useCallback(() => {
  projectionDirtyRef.current = true;
  if (projectionTimerRef.current === null) {
    projectionTimerRef.current = window.setTimeout(() => {
      projectionTimerRef.current = null;
      flushProjection();
    }, STREAM_PROJECTION_INTERVAL_MS);
  }
}, [flushProjection]);

  /**
   *  事件路由器：按 conversationId 取/建 store 条目 → 执行状态变换 → 更新活跃时间；
   *   若为活跃会话则镜像投影（messages/completedToolCallIds/assistantMessageId）
   */
  const applyConversationEvent = useCallback(
    (
      conversationId: string,
      mutate: (entry: ConversationRuntimeState) => void,
      options?: { projection?: 'deferred' | 'immediate' },
    ) => {
      const store = conversationRuntimeStoreRef.current;
      const entry = store.get(conversationId) ?? createRuntimeState(conversationId);
      mutate(entry);
      entry.lastActiveAt = Date.now();
      store.set(conversationId, entry);
      if (conversationId === conversationIdRef.current) {
        if (options?.projection === 'deferred') {
          scheduleProjection();   // 高频流式：标脏 + 节流投影
        } else {
          // 终态/低频：先吸收 pending 流式脏数据（取消定时器），再连同本次 mutate 一并即时投影
          cancelPendingProjection();
          setMessages(entry.messages);
        }
        completedToolCallIdsRef.current = entry.completedToolCallIds;
        assistantMessageIdRef.current = entry.assistantMessageId;
      }
    },
    [createRuntimeState, scheduleProjection, cancelPendingProjection],
  );

  /**
   *  内存管理三道闸门（opportunistic 清扫，切换会话/终态事件/列表变化时执行）：
   *   1. 运行态永不驱逐（conversationRunning===true 条目保留，上界=并发运行会话数）
   *   2. 终态延迟驱逐（terminal && 非活跃 && 距 terminalAt >60s → 删除，终态后 DB 已完整）
   *   3. LRU 硬上限（非运行、非活跃条目按 lastActiveAt 升序淘汰至 ≤12）
   */
  const sweepRuntimeStore = useCallback(() => {
    const store = conversationRuntimeStoreRef.current;
    const activeId = conversationIdRef.current;
    const now = Date.now();
    for (const [id, entry] of Array.from(store.entries())) {
      if (entry.conversationRunning) continue;
      if (id === activeId) continue;
      if (entry.terminal && now - entry.terminalAt > 60_000) {
        store.delete(id);
      }
    }
    const evictable = Array.from(store.entries())
      .filter(([id, entry]) => id !== activeId && !entry.conversationRunning)
      .sort(([, a], [, b]) => a.lastActiveAt - b.lastActiveAt);
    while (evictable.length > 12) {
      const [id] = evictable.shift() as [string, ConversationRuntimeState];
      store.delete(id);
    }
  }, []);

  // 同步 conversationId 到 ref
  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);

  // 只在查询成功后一起切换项目与列表。晚到的旧查询不能替换新列表。
  const selectHistory = useCallback(async (scope: string) => {
    const request = ++historyRequest.current;
    switchingHistory.current = true;
    try {
      const rows = await readHistory(scope);
      if (request !== historyRequest.current) return;
      historyScope.current = scope;
      conversationsRef.current = rows;
      setFilter(scope);
      setConversations(rows);
      return rows;
    } catch {
      if (request === historyRequest.current) messageApiRef.current?.error('无法读取对话列表，请重试');
    } finally {
      if (request === historyRequest.current) switchingHistory.current = false;
    }
  }, []);

  const loadConversations = useCallback(() => selectHistory(historyScope.current), [selectHistory]);

  // 创建对话
  // 一个对话一个 is_running 标志位：
  // - 在途去重：await conv:create 返回前 creatingConversationRef=true，重复触发直接返回 null，
  //   防止双击“新建对话”产生两个会话；
  // - 删除原“全局清空 pendingConversationSendIds / sendingConversationIds 两 Set”的副作用：
  //   A 会话运行中创建 B 时，该全局清空会把 A（乃至全部会话）的 per-conversation 发送守卫
  //   一次性抹掉（前端全局标志位问题）。守卫 Set 中的每个会话条目只能由该会话自身的
  //   终态事件清理（chat:done / chat:error / chat:aborted 处理器，均已按 conversationId
  //   精确移除），禁止任何跨会话全局清空；
  // - 失败反馈：创建失败经 messageApi 提示并返回 null。
  const createConversation = useCallback(async (
    profileId?: string,
    onCreated?: (id: string, stillHere: () => boolean) => Promise<boolean>,
    scope = historyScope.current,
  ) => {
    // 选择模型期间可能切换项目，即使当前对话未变也不能沿用旧范围。
    if (scope !== historyScope.current) return null;
    const projectId = scope === 'none' ? undefined : scope || undefined;
    if (creatingConversationRef.current) return null; // 在途去重（同步 ref，拦 await 前的连击）
    creatingConversationRef.current = true;
// await 前同步捕获"发起创建时的基准位置"（发起那一刻的活跃会话身份）
    const baselineConversationId = conversationIdRef.current;
    const baselineScope = historyScope.current;
    const navigation = navigationRef.current;
    try {
      if (window.electronAPI) {
        const createApi = window.electronAPI.conversations as ConversationsCreateExt;
        const conv = await createApi.create(
          profileId || projectId ? { modelProfileId: profileId, projectId } : undefined,
        );
        if (inHistory(conv, historyScope.current)) {
          setConversations((prev) => [conv, ...prev.filter(c => c.id !== conv.id)]);
        }
// createConversation 不写入按 conversationId 的加载跳过——
//   useChat 不存在按 conversationId 触发加载的 effect；
//   禁止在此新增按 conversationId 的加载 effect（将放大对账覆盖窗口）
        if (conv && conv.id) {
          // 不执行 completedToolCallIdsRef.current.clear()——该 clear 在活跃
          //   镜像期（applyConversationEvent 活跃投影）与当时活跃会话 entry 的
          //   completedToolCallIds 为同一 Set 对象引用，清空会连带清空非新建会话（通常 A）
          //   entry 的防重集合；新会话的防重集合由下方 createRuntimeState 新建空 entry 自带
          // ：职责由 per-conversation 运行态条目承载——store entry 无条件建立：
          //   目标会话运行态承载（后台运行/乐观消息写入均需要 entry），与界面无关
          conversationRuntimeStoreRef.current.set(conv.id, createRuntimeState(conv.id));
// 基准判定：仅当 await 期间用户未离开发起位置时，才切换活跃会话（携带全套视图态收口）；
          //   用户已切换（conversationIdRef.current !== baselineConversationId）→ 新会话只入库进列表，
          //   不抢界面、不清投影、不动错误条（当前所在会话的视图态由 switchConversation 全权负责）
          const stillHere = () => navigation === navigationRef.current && conversationIdRef.current === baselineConversationId;
          // 同一会话也可从全部项目切到项目内。创建期间已离开原列表时不抢焦点。
          if (baselineScope !== historyScope.current) return null;
          if (onCreated && !await onCreated(conv.id, stillHere)) return null;
          if (stillHere()) {
            conversationIdRef.current = conv.id;
            stickToBottomRef.current = true;
            setConversationId(conv.id);
            // 新会话没有历史消息，setMessages([]) 清空当前
            //   投影列表（旧会话消息保留在 per-conversation store entry，切回旧会话时由
            //   switchConversation 水合恢复），同时为该会话建立空的 per-conversation 运行态条目
            setMessages([]);
            assistantMessageIdRef.current = null;
            setShowScrollToBottom(false);
            // setPendingConversationSendIds(new Set()) +
            //   setSendingConversationIds(new Set()) 的全局清空不执行——
            //   per-conversation 守卫仅由该会话自身终态事件清理
            //  （chat:done / chat:error / chat:aborted），禁止跨会话全局清空
            setError(null);
          }
        }
        return conv;
      }
    } catch (err) {
      console.error('[useChat] 创建对话失败:', err);
      messageApiRef.current?.error('创建会话失败，请重试');
      return null;
    } finally {
      creatingConversationRef.current = false;
    }
    return null;
  }, [createRuntimeState]);

  // 新建对话前置检查：读取主进程「最近选择的配置方案 ID」全局变量是否为空
  // - 为空 → 返回当前方案列表供弹框选择；非空 → 无需选择（保持现状）
  const prepareNewConversation = useCallback(async (): Promise<NewConversationCreatePrecheck | null> => {
    if (!window.electronAPI) {
      return null;
    }
    const createApi = window.electronAPI.conversations as ConversationsCreateExt;
    try {
      return await createApi.createPrecheck();
    } catch (err) {
      console.error('[useChat] 新建对话前置检查失败:', err);
      messageApiRef.current?.error('新建对话前置检查失败，请重试');
      return null;
    }
  }, []);

  // 删除对话
  const deleteConversation = useCallback(async (id: string) => {
    try {
      if (window.electronAPI) {
        await window.electronAPI.conversations.delete(id);
        setConversations((prev) => prev.filter((c) => c.id !== id));
        // ：显式删除该会话的运行态存储条目（防泄漏）
        conversationRuntimeStoreRef.current.delete(id);
        if (conversationIdRef.current === id) {
          // 删除当前活跃会话时同步 conversationIdRef.current = null，
          //   消除 ref 残留已删会话 id（残留期内该 id 的事件仍满足 applyConversationEvent
          //   活跃判定而投影到列表态 messages）造成的状态不一致
          conversationIdRef.current = null;
          setConversationId(null);
          setMessages([]);
        }
        return true;
      }
    } catch (err) {
      console.error('[useChat] 删除对话失败:', err);
      messageApiRef.current?.error('删除对话失败，请重试');
    }
    return false;
  }, []);

  // 清理对话（会话批量清理）：IPC 执行 → 运行态条目清理 → 活跃会话重置 → 全量刷新
  const cleanupConversations = useCallback(
    async (options: ConversationCleanupOptions): Promise<ConversationCleanupResult> => {
      const result = await window.electronAPI.conversations.cleanup(options);
      for (const id of result.deletedIds) {
//  显式删除该会话的运行态存储条目（防泄漏）
        conversationRuntimeStoreRef.current.delete(id);
      }
      if (result.deletedIds.includes(conversationIdRef.current ?? '')) {
        // 清理命中当前活跃会话时重置列表态（主区回到列表）
        conversationIdRef.current = null;
        setConversationId(null);
        setMessages([]);
      }
      await loadConversations(); // 按当前项目范围刷新列表
      return result;
    },
    [loadConversations],
  );

  // ============================================================
// 重命名（乐观更新 + IPC；electron.d.ts 类型墙用局部断言）
  // ============================================================

  /** conv 组扩展 API（preload 已暴露，electron.d.ts 声明文件在白名单外未同步） */
  const convExtApi = (window.electronAPI?.conversations ?? {}) as Partial<{
    rename: (params: { id: string; title: string }) =>
      Promise<ConversationListItem | null>;
  }>;

  /** 重命名对话：乐观更新标题 + manual 标志（立即丢弃后到的 generated），失败回滚为重拉列表 */
  const renameConversation = useCallback(
    async (id: string, title: string): Promise<boolean> => {
      const trimmed = title.trim();
      if (!trimmed || !convExtApi.rename) {
        return false;
      }
      manualRenamedConversationIdsRef.current.add(id);
      setConversations((prev) =>
        prev.map((c) => (c.id === id ? { ...c, title: trimmed } : c)),
      );
      try {
        const updated = await convExtApi.rename({ id, title: trimmed });
        if (updated) {
          setConversations((prev) =>
            prev.map((c) => (c.id === id ? { ...c, title: updated.title } : c)),
          );
        }
        return true;
      } catch (err) {
        console.error('[useChat] 重命名对话失败:', err);
        manualRenamedConversationIdsRef.current.delete(id);
        await loadConversations();
        return false;
      }
    },
    [loadConversations],
  );

  // ============================================================
  // 适配层：会话发送状态 helpers
  // ============================================================

  /**
   * 判断指定会话是否在发送中（守卫 3）
   */
  const isConversationSending = useCallback(
    (id: string | null | undefined): boolean => {
      return Boolean(id && sendingConversationIds.has(id));
    },
    [sendingConversationIds],
  );
  /**
   * 判断指定会话是否在流式响应中（per-conversation streaming）
   */
  const isConversationStreaming = useCallback(
    (id: string | null | undefined): boolean => {
      return Boolean(id && streamingConversationIds.has(id));
    },
    [streamingConversationIds],
  );

  /**
   * 设置指定会话的流式状态（per-conversation streaming）
   */
  const setConversationStreaming = useCallback((id: string, streaming: boolean) => {
    setStreamingConversationIds((prev) => {
      if (prev.has(id) === streaming) return prev;
      const next = new Set(prev);
      if (streaming) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);

  /**
   * 判断指定会话是否在等待发送（per-conversation pending send）
   */
  const isConversationPendingSend = useCallback(
    (id: string | null | undefined): boolean => {
      return Boolean(id && pendingConversationSendIds.has(id));
    },
    [pendingConversationSendIds],
  );

  /**
   * 设置指定会话的等待发送状态（per-conversation pending send）
   */
  const setConversationPendingSend = useCallback((id: string, pending: boolean) => {
    setPendingConversationSendIds((prev) => {
      const next = new Set(prev);
      if (pending) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);


  /**
   * 判断指定会话是否在运行（守卫 5）
   * ）
   */
  const isConversationRunning = useCallback(
    (id: string | null | undefined): boolean => {
      if (!id) return false;
      return conversations.some((c) => c.id === id && c.isRunning);
    },
    [conversations],
  );

  /**
   * 设置指定会话的发送状态（true=加入集合，false=移出集合）
   */
  const setConversationSending = useCallback((id: string, sending: boolean) => {
    setSendingConversationIds((prev) => {
      if (prev.has(id) === sending) return prev;
      const next = new Set(prev);
      if (sending) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);

  // 加载对话历史消息
  const loadConversationMessages = useCallback(
    async (id: string, options?: { silent?: boolean; suppressActiveRunResume?: boolean }) => {
// 串行化序号自增，响应回来时检查是否过期
      // 
      const loadSeq = ++conversationLoadSeqRef.current;
      if (!options?.silent) setLoadingId(id);
      try {
        if (window.electronAPI) {
// 恢复单源：conv:get-messages 收敛 { messages }
          //   
          //   独立链路（渲染信号+增量拉取）承载，与本读路径解耦）
          const result = (await window.electronAPI.conversations.getMessages(id)) as
            | {
                messages: ChatMessage[];
              }
            | ChatMessage[];
          const msgs: ChatMessage[] = Array.isArray(result)
            ? result
            : (result.messages || []);
          // 若 loadSeq 不是最新序号（已被新请求覆盖），丢弃本次响应
          if (loadSeq !== conversationLoadSeqRef.current) {
            return;
          }
          // ：守卫语义放宽——响应总是写入 store[id]（对账数据不因在途切走而丢，
          //   见下方 store 写入分支）；仅活跃投影受 conversationIdRef 守卫
          const completedToolCallIds = collectCompletedToolCallIds(msgs);

// hasActiveRun 仅判定 loading assistant（运行中任务显示态由
          //   useExecutorTaskRecords 独立链路承载，本读路径不再恢复任务过程态）
          // 扩展识别 tool 角色 loading 消息——工具执行阶段
          //   （conv:get-messages 依主进程快照 runningToolPlaceholders 合成的 running-tool: 占位）切回会话时
          //   同样恢复 streaming/sending 运行态投影，消除运行指示与消息区矛盾；
          //   恢复与否仍由下方守卫 2（isRunning 权威态）唯一裁决，取消竞态窗口不复活。
          const hasActiveRun = msgs.some(
            (message) =>
              (message.role === 'assistant' || message.role === 'tool') &&
              message.status === 'loading',
          );

          // 手动取消后主进程 runMainAgent 异步退出前（防 loading 复活/挂起）：
          //   runningAssistantMessages 中 status='loading' 的陈旧消息仍会被 conv:get-messages
          //   附加返回；原逻辑无条件按 hasActiveRun 复活 streaming/sending，导致取消后 loading
          //   重新出现且无后续事件收口（长时间挂起）。
          //   守卫 1：chat:aborted 触发的重载（suppressActiveRunResume=true）强制不复活，
          //           防 conversationsRef 渲染期镜像滞后导致守卫失效；
          //   守卫 2：仅当会话列表权威态 isRunning=true 时才恢复（主进程 chat:abort 已先于
          //           chat:aborted 将 isRunning 置 false 并推送 conversation:updated）。
          const resumeActiveRun = hasActiveRun
            && !options?.suppressActiveRunResume
            && Boolean(conversationsRef.current.find((c) => c.id === id)?.isRunning);
          // 权威态非运行（取消竞态窗口）时，将陈旧 loading assistant 消息归一化
          //   为 abort，防止消息气泡复现 loading（语义对齐 markRunningMessagesAbortedInList）
          const finalMsgs = hasActiveRun && !resumeActiveRun
            ? msgs.map((message) =>
                message.role === 'assistant' && message.status === 'loading'
                  ? { ...message, status: 'abort' as const }
                  : message,
              )
            : msgs;

          setConversationStreaming(id, resumeActiveRun);
          setConversationSending(id, resumeActiveRun);

          //  store 化：结果总是写入 store[id]（messages 基座=DB 权威，
          //   conv:get-messages 已附加 runningAssistantMessages 运行态）
          const storeEntry = conversationRuntimeStoreRef.current.get(id) ?? createRuntimeState(id);
          storeEntry.messages = options?.silent ? reuseMessages(storeEntry.messages, finalMsgs) : finalMsgs;
          storeEntry.completedToolCallIds = completedToolCallIds;
          storeEntry.assistantMessageId = resolveActiveAssistantMessageId(finalMsgs);
          storeEntry.conversationRunning = resumeActiveRun;
          storeEntry.lastActiveAt = Date.now();

          conversationRuntimeStoreRef.current.set(id, storeEntry);

          // ：仅当仍活跃时镜像投影
          if (conversationIdRef.current === id) {
            setMessages(storeEntry.messages);
            completedToolCallIdsRef.current = completedToolCallIds;
            assistantMessageIdRef.current = storeEntry.assistantMessageId;
          }
        }
      } catch (err) {
        console.error('[useChat] 加载对话消息失败:', err);
      } finally {
        if (loadSeq === conversationLoadSeqRef.current) setLoadingId(null);
      }
    },
    [setConversationSending, createRuntimeState],
  );

  // 切换对话
  //  多会话隔离改造：store 即时水合 + 切回即 silent 权威对账（不依赖窗口 focus）。
  //   废弃旧三步清理（completedToolCallIdsRef.clear / pending+sending 全清）——
  //   清空/全清会抹掉后台会话的运行态与发送守卫（多会话并行下为破坏性副作用）；
  //   pending/sending 本就是 per-conversation Set，仅依赖终态事件的 per-conversation 清理。
  const switchConversation = useCallback(
    (id: string | null) => {
      navigationRef.current++;
      setLoadingId(null);
// 切会话即取消 pending 节流投影（旧会话数据已在 store，切回即时水合）
      cancelPendingProjection();
      // 步骤 1：重置粘底滚动开关 + 隐藏"滚动到底部"按钮（视图瞬态，原语义保留）
      stickToBottomRef.current = true;
      setShowScrollToBottom(false);
      if (id) {
// 滚动收敛：打开/切换对话 → 发出贴底收敛信号（读序号递增；ChatArea 据此启动收敛事务）
        setScrollSettleTick((tick) => tick + 1);
      }

      setConversationId(id);
      conversationIdRef.current = id;
      setError(null);

      const entry = id ? conversationRuntimeStoreRef.current.get(id) : undefined;
      if (id && entry) {
// 即时水合：以 store（后台持续累积的实时态）渲染，零清空、零闪烁
        setMessages(entry.messages);
        completedToolCallIdsRef.current = entry.completedToolCallIds;
        assistantMessageIdRef.current = entry.assistantMessageId;
        entry.lastActiveAt = Date.now();
// 切回即 silent 终态对账（不依赖 focus；与激活对账经 loadSeq 串行化天然幂等）
        void loadConversationMessages(id, { silent: true });
      } else if (id) {
        // 无 store（首访/重启后）：保持原非静默加载
        setMessages([]);
        completedToolCallIdsRef.current = new Set();
        assistantMessageIdRef.current = null;
        void loadConversationMessages(id);
      } else {
        // id=null 列表态
        setMessages([]);
        completedToolCallIdsRef.current = new Set();
        assistantMessageIdRef.current = null;
      }
      // 切换时机 opportunistic 驱逐（运行态不驱逐/终态60s/LRU 12 条）
      sweepRuntimeStore();
    },
    [loadConversationMessages, sweepRuntimeStore, cancelPendingProjection],
  );

  // ============================================================
  // 200ms 节流函数
  // 
  // ============================================================

  /**
   * 200ms 节流清理函数
   */
  const clearConversationNavigationReloadTimeout = useCallback(() => {
    if (scheduleConversationNavigationReloadTimeoutRef.current !== null) {
      window.clearTimeout(scheduleConversationNavigationReloadTimeoutRef.current);
      scheduleConversationNavigationReloadTimeoutRef.current = null;
    }
  }, []);

  /**
   * 200ms 节流调度函数
   * 200ms 内合并多次"重新加载会话列表"请求
   * 
   * - 清空旧定时器
   * - 设置 200ms 后调 loadConversations
   */
  const scheduleConversationNavigationReload = useCallback(() => {
    clearConversationNavigationReloadTimeout();
    scheduleConversationNavigationReloadTimeoutRef.current = window.setTimeout(() => {
      scheduleConversationNavigationReloadTimeoutRef.current = null;
      void loadConversations();
    }, 200);
  }, [clearConversationNavigationReloadTimeout, loadConversations]);

  // ============================================================
  // 取消后窗口内发送排队重发：取消待收口标记查询 + "可重发"通知
  // ============================================================
  /** 该会话是否存在"取消待收口"标记（取消已发起、前序 chat:send promise 尚未 settle） */
  const isConversationCancelPendingSettle = useCallback(
    (conversationId: string | null): boolean => {
      if (!conversationId) return false;
      return cancelPendingSettleConversationIdsRef.current.has(conversationId);
    },
    [],
  );
  /** 订阅取消待收口"可重发"通知（参数=已收口会话 ID）；返回退订函数 */
  const onCancelPendingSettleReissue = useCallback(
    (listener: (conversationId: string) => void) => {
      cancelPendingSettleReissueListenersRef.current.add(listener);
      return () => {
        cancelPendingSettleReissueListenersRef.current.delete(listener);
      };
    },
    [],
  );
  /** 内部：向订阅者发出"可重发"通知（单订阅者异常不影响其余订阅者） */
  const notifyCancelPendingSettleReissue = useCallback((conversationId: string) => {
    for (const listener of Array.from(cancelPendingSettleReissueListenersRef.current)) {
      try {
        listener(conversationId);
      } catch (err) {
        console.error('[useChat] 取消待收口可重发通知回调异常:', err);
      }
    }
  }, []);

  // 发送消息
  // ============================================================
  // sendMessage 不再依赖整体 files 数组提交方式
  // - 入参 attachments: SendAttachment[]（来自 file:upload 已落盘的元数据）
  // - IPC chat:send 时只传 { id?, name, size, contentType, storageKey }（无 data 字段）
  // - 主进程通过 storageKey 从磁盘读取已上传文件
  // ============================================================
  const sendMessage = useCallback(
    async (
      text: string,
      attachments: SendAttachment[] = [],
      targetConversationId?: string | null,
      executionTarget?: import('@shared/project-ssh').ExecutionTarget,
    ): Promise<boolean> => {
      const trimmed = text.trim();
      // ============================================================
      // 发送五重守卫（任一不满足则静默 return）
      // ============================================================
      // 守卫 1：hasText（trim 后非空）或 hasAttachments（已有附件）
      const hasText = trimmed.length > 0;
      const hasAttachments = attachments.length > 0;
      if (!hasText && !hasAttachments) return false;
      // 守卫 2：!isConversationPendingSend(activeConversationId)（per-conversation）
      // ：目标会话显式传入优先（ChatShell 在任何 await 前捕获的会话 ID）；
      //   未传时回退 conversationIdRef.current（既有语义）。五重守卫一律按该目标会话 ID
      //   判定，B 的发送不会被 A 的运行状态拦截，A 的运行也不会被 B 误中止。
      const activeConvId = targetConversationId ?? conversationIdRef.current;
      if (isConversationPendingSend(activeConvId) || (activeConvId ? pendingSendRef.current.has(activeConvId) : false)) return false;
      // 守卫 3：!isConversationSending(activeConversationId)
      if (isConversationSending(activeConvId)) return false;
      // 守卫 5：!isConversationRunning(activeConversationId)
      if (isConversationRunning(activeConvId)) return false;

      // convId 提前声明，用于 per-conversation pending/streaming 状态设置
      // ：convId 与守卫同源（目标会话 ID），消除 await 期间 ref 漂移导致的错投递
      let convId: string | null = activeConvId;
      const userMsgId = nextMessageId();
      const assistantMsgId = nextMessageId();

      setError(null);
      if (convId) {
        setConversationPendingSend(convId, true);
        pendingSendRef.current.add(convId);
      }
      // ============================================================
      // 用户主动发送：强制粘底滚动 + 隐藏向下箭头按钮
      // 用户主动发送时 setShowScrollToBottom(false)
      // ============================================================
      stickToBottomRef.current = true;
      setShowScrollToBottom(false);

      try {
        // 确保有对话
        if (!convId) {
          const conv = await createConversation(); // 基准判定在函数内统一生效
          if (!conv) {
            // 去重命中（creatingConversationRef 在途）或创建失败（失败已在 createConversation catch 内提示）
            // 此前无任何守卫副作用：pendingSend 未置位（convId=null 跳过）、乐观消息未写入、
            // streaming/sending 未置位 → 返回 false 由上游恢复草稿
            return false;
          }
          convId = conv.id;
          // 界面切换判定由 createConversation 的基准分支统一承载
        }

        // 添加用户消息（status='local' 本地乐观插入）
        // 历史消息附件回显：本地乐观 user 消息携带 attachments（来自 useFileUpload.pendingFiles）
        //   待 chat:user-message-created 事件回传后由替换为权威 serverMsg（保持 attachments）
        const userMsg: ChatMessage = {
          id: userMsgId,
          role: 'user',
          content: buildLocalUserDisplayText(text, attachments),
// 直接携带 SendAttachment→ChatAttachment,渲染器按 attachments 字段渲染图片缩略图/文件条
          ...(attachments.length > 0
            ? {
                attachments: attachments.map((att) => ({
                  id: att.id ?? '',
                  name: att.name,
                  size: att.size,
                  contentType: att.contentType,
                  storageKey: att.storageKey,
                  uploadedAt: new Date().toISOString(),
                })),
              }
            : {}),
          status: 'local',
          createdAt: new Date().toISOString(),
        };
        // 添加助手占位消息
        const assistantMsg: ChatMessage = {
          id: assistantMsgId,
          role: 'assistant',
          content: '',
          thinking: '',
          toolCalls: [],
          status: 'loading',
          createdAt: new Date().toISOString(),
        };
// 乐观消息与目标 id 经路由器写入 per-conversation 运行态存储
        //   （目标 id 写入 entry；活跃时镜像投影，行为不变）
        if (convId) {
          applyConversationEvent(convId, (entry) => {
            entry.messages = [...entry.messages, userMsg, assistantMsg];
            entry.assistantMessageId = assistantMsgId;
            entry.conversationRunning = true;
            entry.terminal = false;
            entry.terminalAt = 0;
          });
        } else {
          setMessages((prev) => [...prev, userMsg, assistantMsg]);
        }
        assistantMessageIdRef.current = assistantMsgId;

        setConversationStreaming(convId!, true);
        if (convId) {
          setConversationSending(convId, true);
          setConversationPendingSend(convId, false);
          pendingSendRef.current.delete(convId);
        }

        // 通过 IPC 发送消息
        // 只传 storageKey 元数据，主进程从磁盘读取已上传文件
        if (window.electronAPI && convId) {
          lastChatErrorEventsRef.current = lastChatErrorEventsRef.current.filter(item => item.conversationId !== convId);
          await window.electronAPI.chat.send({
            executionTarget,
            conversationId: convId,
            message: trimmed,
            assistantMessageId: assistantMsgId,
            files: attachments.map((att) => ({
              id: att.id,
              name: att.name,
              size: att.size,
              contentType: att.contentType,
              storageKey: att.storageKey,
            })),
          });
        }
// sendMessage 末尾不做提前重置
        // 守卫状态（pendingConversationSend / sendingConversationIds）由流式结束事件统一清理
        // - chat:done → unsubDone 中清理
        // - chat:error → unsubError 中清理
        // - chat:aborted → unsubAborted 中清理
        // 避免在流式还在进行时守卫过早重置导致守卫失效
        return true; // 已受理并完成 chat:send 投递
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // ：主进程 chat:send 并发拒绝错误码（ERR_CONVERSATION_RUNNING='CONVERSATION_RUNNING'，
//   ipc-handlers.ts 抛出的 ERR_CONVERSATION_RUNNING 翻译为中文提示
        const friendlyErrMsg = errMsg.includes('CONVERSATION_RUNNING')
          ? '该会话正在回复中，请等待完成或先停止后再发送'
          : errMsg;
        if (convId) {
          if (convId === conversationIdRef.current) reportChatError(convId, friendlyErrMsg);
          if (errMsg.includes('CONVERSATION_RUNNING')) {
            // 另一窗口先取得该会话。只撤回本次乐观占位，不把对方的运行标为中止。
            applyConversationEvent(convId, entry => {
              entry.messages = entry.messages.filter(m => m.id !== userMsgId && m.id !== assistantMsgId);
              if (entry.assistantMessageId === assistantMsgId) entry.assistantMessageId = null;
            });
            await loadConversationMessages(convId, { silent: true });
          } else {
            applyConversationEvent(convId, entry => {
              entry.messages = markRunningMessagesAbortedInList(entry.messages);
            });
            setConversationStreaming(convId, false);
          }
          setConversationPendingSend(convId, false);
          pendingSendRef.current.delete(convId);
          setConversationSending(convId, false);
        }
        // sendMessage catch 块归一化消息状态
        //   IPC.chat.send() 抛错时不会触发 chat:error 事件（chat:error 仅在流式过程中触发）
        //   因此 catch 块需自行把已经 push 的 loading 消息归一化为 abort
        //   （convId 为空 = 创建会话失败路径：乐观消息尚未写入任何 entry，无需归一化）
        return false; // 异常路径（含 chat:send 投递失败）一律视为未受理，由上游恢复草稿
      } finally {
        // 前序 chat:send promise settle 收口（成功返回与 catch 的 ERR_ABORTED
        //   等抛错路径均覆盖）。无论标记是否存在一律清理该会话"取消待收口"标记（防残留
        //   导致误排队重发）；标记确实存在（=取消场景收口）时产生"可重发"通知——
        //   ChatShell 在该会话 flightKey 释放后把取消窗口内暂存的待发内容自动重发。
        //   注意：守卫 early-return（未发起 chat:send）不会进入 try，不受影响。
        if (convId && cancelPendingSettleConversationIdsRef.current.delete(convId)) {
          notifyCancelPendingSettleReissue(convId);
        }
      }
    },
    [
      isConversationPendingSend,
      isConversationSending,
      isConversationRunning,
      createConversation,
      reportChatError,
      loadConversationMessages,
      applyConversationEvent,
      setConversationSending,
      notifyCancelPendingSettleReissue,
    ],
  );

  // 中止对话
  // ：可选 targetConversationId 显式绑定目标会话（停止按钮身份锚定，防漂移误中止他话）；
  //   未传时回退 conversationIdRef.current（当前活跃会话，原有语义）
  const abortChat = useCallback((targetConversationId?: string | null) => {
    const convId = targetConversationId ?? conversationIdRef.current;
    if (convId) {
      try {
        if (window.electronAPI) {
          window.electronAPI.chat.abort(convId);
          // 取消发起即记录"取消待收口"标记（按会话 ID 键控）。该会话此刻
          //   必有在途 chat:send promise（其 IPC resolve 依赖主进程 runMainAgent 完整退出，
          //   flightKey 释放晚于取消同步清理出的 UI 恢复）；ChatShell 据此把取消窗口内的
          //   发送请求暂存排队重发，而非被 flightKey 防重入静默拦截。
          cancelPendingSettleConversationIdsRef.current.add(convId);
        }
      } catch (err) {
        console.error('[useChat] 中止失败:', err);
      }
    }
    // ============================================================
    // abort 归一化：status='loading' → 'abort'，
    // tool 空 result → '已取消。'
    // 多会话契约：归一化经 applyConversationEvent 显式作用于当前活跃会话 entry
    //   （活跃投影由路由器镜像）。停止按钮只中止当前活跃会话，其他会话运行
    //   不受影响（chat.abort 本就 per-conversation 定向：主进程 abortConversationRun 按
    //   conversationId 索引 AbortController，ipc-handlers chat:abort 实证）
    // ============================================================
    if (convId) {
      applyConversationEvent(convId, (entry) => {
        entry.assistantMessageId = null;
        entry.messages = markRunningMessagesAbortedInList(entry.messages);
      });
    } else {
      setMessages((prev) => markRunningMessagesAbortedInList(prev));
      assistantMessageIdRef.current = null;
    }
    if (convId) {
      setConversationStreaming(convId, false);
      setConversationPendingSend(convId, false);
      setConversationSending(convId, false);
    }
  }, [setConversationSending, applyConversationEvent]);

  const markWaiting = useCallback((id: string, waiting: boolean) => {
    setConversations(rows => {
      const index = rows.findIndex(row => row.id === id);
      if (index < 0 || !rows[index].isRunning || !!rows[index].awaitingAnswer === waiting) return rows;
      const next = [...rows];
      next[index] = { ...rows[index], awaitingAnswer: waiting };
      return next;
    });
  }, []);

  const expireQuestion = useCallback((id: string, questionId: string) => {
    applyConversationEvent(id, entry => {
      const index = entry.messages.findIndex(m => m.toolCall?.questionId === questionId && m.status === 'loading');
      if (index < 0) return;
      const next = [...entry.messages];
      next[index] = { ...next[index], status: 'error', toolCall: { ...next[index].toolCall!, status: 'error' } };
      entry.messages = next;
      markWaiting(id, false);
    });
  }, [applyConversationEvent, markWaiting]);

  // ============================================================
  // IPC 事件订阅
  // ============================================================

  useEffect(() => {
    if (!window.electronAPI) {
      return;
    }

    const cleanups: Array<() => void> = [];

    // chat:thinking → 思考内容
    // 优先使用后端发来的完整 segments + thinking，delta 仅作兜底
    //   完整 payload 避免切回会话后只追加切换后新 delta，丢失切换前累积的 segments
    // 订阅回调体为 handleThinkingEvent（校验+applyConversationEvent 块）
    const handleThinkingEvent = (data: ThinkingPayload) => {
      // 多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不丢弃）
      if (!data || !data.conversationId) return;

      applyConversationEvent(data.conversationId, (entry) => {
        // 目标 id 查找于 per-conversation 运行态条目
        const targetId = entry.assistantMessageId;
        if (!targetId) return;
        const next = [...entry.messages];
        const targetIdx = next.findIndex((m) => m.id === targetId);
        if (targetIdx === -1) return;

        // 矫正事件②配套：segments 为空但携带全量 thinking 时整体覆盖
        //   （重试复位矫正事件 delta=''、segments 可能为空数组，thinking 为基线全量；
        //     正常全量事件 segments 非空走下方分支，旧协议 delta 兜底事件无 thinking 不受影响）
        if ((!Array.isArray(data.segments) || data.segments.length === 0)
            && typeof data.thinking === 'string') {
          next[targetIdx] = {
            ...next[targetIdx],
            thinking: data.thinking,
            status: 'loading',
          };
          entry.messages = next;
          return;
        }

// 优先使用后端发来的完整 segments + thinking（后端累积）
//   data.segments 来自 main-agent.ts emit，含完整分段结构
        if (Array.isArray(data.segments) && data.segments.length > 0) {
          next[targetIdx] = {
            ...next[targetIdx],
            thinking: typeof data.thinking === 'string' ? data.thinking : next[targetIdx].thinking,
            segments: sanitizeSegmentsForRender(data.segments),  // 元素级净化（含深拷贝，避免引用共享）
            status: 'loading',
          };
          entry.messages = next;
          return;
        }

        // 兜底：仅用 delta 重建（兼容无全量字段的旧协议载荷）
        const thinkingDelta = data.delta || '';
// 推理文本处理：前端流式累积 message.segments
        //   
        //   若最后一段已是 reasoning，则将 delta 追加到该段 text；否则新建一条 reasoning 段
        //   segments 字段被 ChatMessageContent 用于 Think 组件按段折叠展开
        // 兜底重建前对既有 segments 做元素级净化（剔除 null/畸形元素、reasoning
        //   text 归一），保证 lastSegment 判定与 text 追加不因畸形元素抛错/误判
        const existingSegments = sanitizeSegmentsForRender(
          next[targetIdx].segments || [],
        );
        const updatedSegments: AssistantMessageSegment[] = existingSegments.length
          ? [...existingSegments]
          : [];
        const lastSegment = updatedSegments[updatedSegments.length - 1];
        if (lastSegment && lastSegment.type === 'reasoning') {
          lastSegment.text = (lastSegment.text || '') + thinkingDelta;
        } else {
          updatedSegments.push({
            id: crypto.randomUUID(),
            type: 'reasoning',
            text: thinkingDelta,
          });
        }
        next[targetIdx] = {
          ...next[targetIdx],
          thinking: (next[targetIdx].thinking || '') + thinkingDelta,
          segments: updatedSegments,
          status: 'loading',
        };
        entry.messages = next;
      }, { projection: 'deferred' });
    };
// 渲染端合帧：在订阅回调与 applyConversationEvent 路由器之间插入合帧器。
    //   仅幂等全量事件（segments 全量 / thinking 全量覆盖）入桶 last-wins 合并至 rAF 窗口
    //   （~16.7ms）再应用，渲染端 apply 频率从事件到达频率（一轮 905 增量）降至 ≤帧率；
    //   纯 delta 兜底事件（旧协议无全量字段）同步透传，顺序与语义保持。
    //   路由器仍是唯一状态入口（L899 语义零改动）；多会话按 conversationId 分桶互不阻塞（保持）。
    const thinkingMerger = createThinkingEventMerger<ThinkingPayload>(
      (d) => `${d.conversationId}|chat-thinking`,
      (d) => (Array.isArray(d.segments) && d.segments.length > 0) || typeof d.thinking === 'string',
      handleThinkingEvent,
    );
    const unsubThinking = window.electronAPI.on('chat:thinking', (payload: unknown) => {
      thinkingMerger.push(payload as ThinkingPayload);
    });
    cleanups.push(unsubThinking, () => thinkingMerger.dispose());

    // chat:chunk → 流式文本
    const unsubChunk = window.electronAPI.on('chat:chunk', (payload: unknown) => {
      const data = payload as ChunkPayload;
      //  多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
      if (!data || !data.conversationId) return;
      // 无 isThinking 直接 return 分支——
      //   reasoning_split 模式下，main-agent 将 chunk 与 thinking 拆分为两个独立事件
      //   chunk 事件只承载 content delta（isThinking 恒为 false）
      //   reasoning 增量由 chat:thinking 事件单独处理（见 L709-L725）
// 根据 finishReason 决定 message.status
      //   - 'stop' / 'length': 流正常结束 → status='success'
      //   - 'tool_calls': 流结束是因为工具调用,继续等 chat:tool-call 完成后由 chat:done 设置
      //   - undefined: 流式过程中 → status='loading'
      const nextStatus: ChatMessage['status'] =
        data.finishReason === 'stop' || data.finishReason === 'length'
          ? 'success'
          : 'loading';

      applyConversationEvent(data.conversationId, (entry) => {
        // 目标 id 查找于 per-conversation 运行态条目
        const targetId = entry.assistantMessageId;

        if (!targetId) return;

        const next = [...entry.messages];
        const targetIdx = next.findIndex((m) => m.id === targetId);
        if (targetIdx === -1) return;
        next[targetIdx] = data.reset
          // 矫正事件①分支：重试复位——整体覆盖为基线全量（截断 attempt-1 残留增量）
          ? { ...next[targetIdx], content: data.content ?? '', status: 'loading' as const }
          : {
              ...next[targetIdx],
              content: (next[targetIdx].content || '') + (data.delta || ''),
              status: nextStatus,
            };
        entry.messages = next;
      }, { projection: 'deferred' });
    });
    cleanups.push(unsubChunk);

    // chat:tool-call → 工具调用通知
    const unsubToolCall = window.electronAPI.on('chat:tool-call', (payload: unknown) => {
      const data = payload as ToolCallPayload;
      //  多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
      if (!data || !data.conversationId) return;

      applyConversationEvent(data.conversationId, (entry) => {
        // 提问以主进程生成的 questionId 区分轮次，模型的 callId 可能重复。
        if (data.name === 'ask_user' && data.questionId) {
          entry.completedToolCallIds.delete(data.callId);
          markWaiting(data.conversationId, true);
        }
        if (entry.completedToolCallIds.has(data.callId)) return;

        const startedAt = new Date().toISOString();
        const newToolCall: ToolCallInfo = {
          callId: data.callId,
          questionId: data.questionId,
          name: data.name,
          arguments: data.arguments,
          status: 'loading',
          startedAt,
          isDelegatedExecutor: data.isDelegatedExecutor,
        };

// 主智能体自身工具（非委派）→ 运行态占位消息（工具启动瞬间即可见，带 loading 态）
        //   占位消息 id 固定为 `running-tool:` + callId（可推导，禁止随机 id；供 tool-result /
        //   真实 tool 消息到达时按同一 id 精确收口）；已存在同 id 则原地推进（幂等，禁止重复追加）
        if (data.isDelegatedExecutor !== true) {
          const placeholderId = `running-tool:${data.callId}`;
          const placeholderIdx = entry.messages.findIndex((m) => m.id === placeholderId);
          if (placeholderIdx !== -1) {
            const occupied = [...entry.messages];
            occupied[placeholderIdx] = {
              ...occupied[placeholderIdx],
              status: 'loading',
              toolCall: {
                ...occupied[placeholderIdx].toolCall,
                ...newToolCall,
                startedAt: occupied[placeholderIdx].toolCall?.startedAt ?? startedAt,
                createdAt: occupied[placeholderIdx].toolCall?.createdAt ?? startedAt,
                isDelegatedExecutor: false,
              },
            };
            entry.messages = occupied;
            return;
          }
          const runningPlaceholder: ChatMessage = {
            id: placeholderId,
            role: 'tool',
            content: '',
            createdAt: startedAt,
            status: 'loading',
            toolCall: {
              ...newToolCall,
              createdAt: startedAt,
              isDelegatedExecutor: false,
            },
          };
          entry.messages = [...entry.messages, runningPlaceholder];
          return;
        }

        // 目标 id 查找于 per-conversation 运行态条目
        const targetId = entry.assistantMessageId;
        if (!targetId) return;
        const next = [...entry.messages];
        const targetIdx = next.findIndex((m) => m.id === targetId);
        if (targetIdx === -1) return;
        if ((next[targetIdx].toolCalls || []).some((tc) => tc.callId === data.callId)) {
          return;
        }
        next[targetIdx] = {
          ...next[targetIdx],
          toolCalls: [...(next[targetIdx].toolCalls || []), newToolCall],
          status: 'loading',
        };
        entry.messages = next;
      });
    });
    cleanups.push(unsubToolCall);

    // chat:tool-result → 工具调用结果
    const unsubToolResult = window.electronAPI.on('chat:tool-result', (payload: unknown) => {
      const data = payload as ToolResultPayload;
      //  多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
      if (!data || !data.conversationId) return;

      applyConversationEvent(data.conversationId, (entry) => {
        // 防重复：如果该 callId 已完成，跳过（防止重复处理工具结果）
        if (entry.completedToolCallIds.has(data.callId)) return;
        const placeholderId = `running-tool:${data.callId}`;
        const placeholderIdx = entry.messages.findIndex((m) => m.id === placeholderId);
        const placeholderToolCall = entry.messages[placeholderIdx]?.toolCall;
        if (data.name === 'ask_user') {
          // 同批无效问题及重用 callId 的迟到结果均不能结束当前确认。
          if (placeholderToolCall?.questionId && placeholderToolCall.questionId !== data.questionId) return;
          if (data.questionId) markWaiting(data.conversationId, false);
        }

        const finishedAt = new Date().toISOString();
        // 目标 id 查找于 per-conversation 运行态条目
        const targetId = entry.assistantMessageId;
        if (targetId) {
          const next = [...entry.messages];
          const targetIdx = next.findIndex((m) => m.id === targetId);
          if (targetIdx !== -1) {
            const toolCalls = (next[targetIdx].toolCalls || []).map((tc) =>
              tc.callId === data.callId
                ? {
                    ...tc,
                    result: data.result,
                    status: data.success ? ('success' as const) : ('error' as const),
                    isError: !data.success,
                    finishedAt,
                  }
                : tc,
            );
            next[targetIdx] = { ...next[targetIdx], toolCalls };
            entry.messages = next;
          }
        }
// 同步收口运行态占位消息（字段与 assistant 侧 toolCall 结果保持一致）
        if (placeholderToolCall) {
          const withPlaceholder = [...entry.messages];
          withPlaceholder[placeholderIdx] = {
            ...withPlaceholder[placeholderIdx],
            status: data.success ? ('success' as const) : ('error' as const),
            toolCall: {
              ...placeholderToolCall,
              result: data.result,
              status: data.success ? ('success' as const) : ('error' as const),
              isError: !data.success,
              finishedAt,
            },
          };
          entry.messages = withPlaceholder;
        }
        // 防重复：处理完成后记录 callId，防止后续重复处理
        entry.completedToolCallIds.add(data.callId);
      });
    });
    cleanups.push(unsubToolResult);

    // 回复终态先于会话列表更新到达，输入框与侧栏须在同一次更新中退出运行态。
    const finishReply = (id: string) => {
      setConversationStreaming(id, false);
      setConversationSending(id, false);
      setConversationPendingSend(id, false);
      setConversations(rows => {
        const index = rows.findIndex(row => row.id === id && (row.isRunning || row.awaitingAnswer));
        if (index === -1) return rows;
        const next = [...rows];
        next[index] = { ...rows[index], isRunning: false, awaitingAnswer: false };
        return next;
      });
    };

    // chat:done → 对话完成
    const unsubDone = window.electronAPI.on('chat:done', (payload: unknown) => {
      const data = payload as DonePayload;
      if (!data || !data.conversationId) return;

      //  终态分支经路由器对任意会话 entry 生效（后台会话也能正确收口，不再仅活跃会话）
      applyConversationEvent(data.conversationId, (entry) => {
        entry.assistantMessageId = null;
        entry.conversationRunning = false;
        entry.terminal = true;
        entry.terminalAt = Date.now();
// 终态清掉仍残留的运行态工具占位（id 以 running-tool: 开头且仍 loading）
        const nextMsgs = entry.messages.filter(
          (m) => !(m.id.startsWith('running-tool:') && m.status === 'loading'),
        );
// 关闭所有 loading 状态的 assistant 消息（处理 while 循环多轮迭代）
        for (let idx = 0; idx < nextMsgs.length; idx++) {
          if (nextMsgs[idx].role === 'assistant' && nextMsgs[idx].status === 'loading') {
            nextMsgs[idx] = { ...nextMsgs[idx], status: 'success' };
          }
        }
        entry.messages = nextMsgs;
      });

      finishReply(data.conversationId);

// 活跃对话才 silent 重载（后台会话无需拉取：DB 已完整，切回时对账）
      if (data.conversationId === conversationIdRef.current) {
        // chat:done 后静默刷新当前会话，从 DB 恢复权威消息/快照状态
        void loadConversationMessages(data.conversationId, { silent: true });
      }
      // ：终态时机 opportunistic 驱逐
      sweepRuntimeStore();
    });
    cleanups.push(unsubDone);

    // chat:error → 错误通知
    const unsubError = window.electronAPI.on('chat:error', (payload: unknown) => {
      const data = payload as ErrorPayload;
      if (!data || !data.conversationId) return;

      //  终态分支经路由器对任意会话 entry 生效（后台会话目标消息也置 error）
      applyConversationEvent(data.conversationId, (entry) => {
        entry.conversationRunning = false;
        entry.terminal = true;
        entry.terminalAt = Date.now();
        // 目标 id 查找于 per-conversation 运行态条目
        const targetId = entry.assistantMessageId;
        if (targetId) {
          const next = [...entry.messages];
          const targetIdx = next.findIndex((m) => m.id === targetId);
          if (targetIdx !== -1) {
            next[targetIdx] = {
              ...next[targetIdx],
              status: 'error',
              content: next[targetIdx].content || data.error || '发生错误',
            };
            entry.messages = next;
          }
        }
      });

      finishReply(data.conversationId);
      if (data.conversationId === conversationIdRef.current) {
        assistantMessageIdRef.current = null;
      }
      reportChatError(data.conversationId, data.error || '对话出错');
      sweepRuntimeStore();
    });
    cleanups.push(unsubError);

    // chat:title → 对话标题事件（首轮生成 source=generated / 自定义重命名 source=manual）
    // 
// manual 无条件更新并建立 manual 标志；generated 到达时若该会话
    //   已被 manual 更新过则丢弃（自定义标题最终生效，晚到生成标题不覆盖）
    const unsubTitle = window.electronAPI.on(IPC_CHAT.TITLE, (payload: unknown) => {
      const data = payload as TitlePayload;
      if (!data?.conversationId || !data?.title) return;

      if (data.source === 'manual') {
        manualRenamedConversationIdsRef.current.add(data.conversationId);
      } else if (manualRenamedConversationIdsRef.current.has(data.conversationId)) {
        // 晚到的生成标题：该会话已被自定义更新过 → 丢弃
        return;
      }

      setConversations((prev) => {
        const idx = prev.findIndex((c) => c.id === data.conversationId);
        if (idx === -1) {
          return prev;
        }
        const next = [...prev];
        next[idx] = {
          ...next[idx],
          title: data.title,
          // generated 入库会刷新 updated_at（现状行为保持）；manual 重命名不动列表排序
          ...(data.source === 'generated' ? { updatedAt: new Date().toISOString() } : {}),
        };
        return next;
      });
    });
    cleanups.push(unsubTitle);

    const unsubConversationUpdated = window.electronAPI.on(
      IPC_CONV.UPDATED,
      (payload: unknown) => {
        const data = payload as ConversationUpdatedPayload;
        const conversation = data?.conversation;
        if (!conversation?.id) return;
        // 后台任务可能不在当前项目的列表里，运行状态随主进程事件更新。
        const runtime = conversationRuntimeStoreRef.current.get(conversation.id);
        if (runtime) runtime.conversationRunning = conversation.isRunning;

        setConversations((prev) => {
          const idx = prev.findIndex((item) => item.id === conversation.id);
          if (!inHistory(conversation, historyScope.current)) {
            return idx === -1 ? prev : prev.filter(item => item.id !== conversation.id);
          }
          if (idx === -1) {
            return [conversation, ...prev];
          }

          const previousConv = prev[idx];
          const next = [...prev];
          next[idx] = {
            ...previousConv,
            ...conversation,
          };

          return next;
        });
      },
    );
    cleanups.push(unsubConversationUpdated);

    // ============================================================
    // chat:user-message-created
    // 已由主进程真实推送（main-agent.ts 对应 emit → ipc-handlers.ts 白名单转发）
    // 收到后将 status='local' 的本地乐观 user 消息替换为服务端真实消息
    // ============================================================
    const unsubUserMessageCreated = window.electronAPI.on(
      IPC_CHAT.USER_MESSAGE_CREATED,
      (payload: unknown) => {
        const data = payload as UserMessageCreatedPayload;
        //  多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
        if (!data || !data.message || data.message.role !== 'user') return;
        if (!data.conversationId) return;
        // 历史消息附件回显：从主进程 payload 中读取 attachments（持久化在 messages 表的 payload_json）
        //   payloadAttachments 的解析由 main-agent 端把 ChatAttachment[] 写入 data.message.attachments
        const payloadAttachmentsRaw: unknown = (data.message as { attachments?: unknown })
          .attachments;
        const attachments: ChatAttachment[] | undefined = Array.isArray(payloadAttachmentsRaw)
          ? (payloadAttachmentsRaw as ChatAttachment[])
          : undefined;
        const serverMsg: ChatMessage = {
          id: data.message.id,
          role: 'user',
          content: data.message.content,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          status: 'success',
          createdAt: data.message.createdAt,
        };
        applyConversationEvent(data.conversationId, (entry) => {
          entry.messages = replaceLatestLocalUserInList(entry.messages, serverMsg);
        });
      },
    );
    cleanups.push(unsubUserMessageCreated);

    // ============================================================
    // chat:assistant-started / chat:assistant-done 两态
    // （主进程 main-agent emit → ipc-handlers 白名单转发，按 message.id upsert）
    // - started: 初始化 assistant 消息（status='loading'）
    // - done: 标记 status='success' 或 'error'
    // 思考与工具进度不经由 assistant 通道：思考增量走 chat:thinking、
    // 工具进度走 chat:tool-call / chat:tool-result（各自独立订阅，见上方）。
    // ============================================================
    const unsubAssistantStarted = window.electronAPI.on(
      IPC_CHAT.ASSISTANT_STARTED,
      (payload: unknown) => {
        const data = payload as AssistantStartedPayload;
        //  多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
        //   ：assistantMessageId 职责由 entry 承载（先写 entry 再 upsert）
        if (!data || !data.message || data.message.role !== 'assistant' || !data.conversationId) return;
        applyConversationEvent(data.conversationId, (entry) => {
          // 双保险守卫（防取消任务后 loading 不停止）：终态已到（terminal=true，chat:aborted
          //   已归一化）且主进程权威态非运行（chat:abort 已置 isRunning=false 并推送
          //   conversation:updated）时，本事件为取消竞态窗口内的晚到 started——直接丢弃，
          //   不复活 loading、不重置 assistantMessageId/conversationRunning（保住 abortChat/
          //   chat:aborted 已建立的 assistantMessageId=null 防线）。
          //   注意：不得仅以 entry.terminal 一刀切——正常多轮任务下一轮合法 started 也会在
          //   上一轮 terminal=true 后到达，届时 sendMessage 已重置 terminal=false 且主进程
          //   isRunning=true，须两条件同时绑定方能精确命中取消竞态窗口、不误杀正常下一轮。
          if (
            entry.terminal
            && !(conversationsRef.current.find((c) => c.id === data.conversationId)?.isRunning ?? entry.conversationRunning)
          ) {
            return;
          }
          entry.assistantMessageId = data.message.id;
          entry.conversationRunning = true;
          entry.messages = upsertMessageById(entry.messages, { ...data.message, status: 'loading' });
        });
      },
    );
    cleanups.push(unsubAssistantStarted);

    const unsubAssistantDone = window.electronAPI.on(
      IPC_CHAT.ASSISTANT_DONE,
      (payload: unknown) => {
        const data = payload as AssistantDonePayload;
        //  多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
        if (!data || !data.message || data.message.role !== 'assistant') return;
        if (!data.conversationId) return;
        // done 事件：保持后端推送的 status（success / error），若缺省则为 success
        const finalStatus: ChatMessage['status'] =
          data.message.status === 'error' ? 'error' : 'success';
        applyConversationEvent(data.conversationId, (entry) => {
          entry.messages = upsertMessageById(entry.messages, { ...data.message, status: finalStatus });
        });
      },
    );
    cleanups.push(unsubAssistantDone);

    const unsubToolMessageCreated = window.electronAPI.on(
      IPC_CHAT.TOOL_MESSAGE_CREATED,
      (payload: unknown) => {
        const data = payload as ToolMessageCreatedPayload;
        //  多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
        if (!data || !data.message || data.message.role !== 'tool') return;
        if (!data.conversationId) return;
        const toolCallId = data.message.toolCall?.callId;
        applyConversationEvent(data.conversationId, (entry) => {
// 真实 tool 消息直接 upsert；
          //   运行中虚拟任务卡由 ChatArea existingToolCallIds 去重替换（新链路自然切换）
          if (toolCallId) {
            entry.completedToolCallIds.add(toolCallId);
// 真实 tool 消息落位前先按 running-tool: 前缀精确移除该 callId 的运行态占位
            entry.messages = entry.messages.filter(
              (m) => !m.id.startsWith(`running-tool:${toolCallId}`),
            );
          }
          entry.messages = upsertMessageById(entry.messages, data.message);
        });
      },
    );
    cleanups.push(unsubToolMessageCreated);

    // ============================================================
// 批次完成事件 tool.batch.completed：批内工具调用全部结束
    //   （含全中止批次，主进程在全中止 throw 之前发送）→ 按 isError 收口 running 快照
    //    多会话隔离：按 conversationId 路由到运行态存储（非活跃会话事件不再丢弃）
    // ============================================================
// 终态信号 + 拉取对账收口（新 hook useExecutorTaskRecords）；
    //   仅保留批内 callId 防重登记（真实 tool 消息到达前的重复 tool-result 防线）
    const unsubToolBatchCompleted = window.electronAPI.on(
      IPC_CHAT.TOOL_BATCH_COMPLETED,
      (payload: unknown) => {
        const data = payload as ToolBatchCompletedPayload;
        if (!data || !data.conversationId) return;
        applyConversationEvent(data.conversationId, (entry) => {
          for (const callId of data.toolCallIds) {
            entry.completedToolCallIds.add(callId);
          }
        });
      },
    );
    cleanups.push(unsubToolBatchCompleted);

    // ============================================================
    // chat:aborted
    // 已由主进程真实推送（main-agent.ts 对应 emit → ipc-handlers.ts 白名单转发）
    // 收到后统一归一化 loading → abort，tool 空 result → '已取消。'
    // ============================================================
    const unsubAborted = window.electronAPI.on(
      IPC_CHAT.ABORTED,
      (payload: unknown) => {
        const data = payload as AbortedPayload;
        if (!data || !data.conversationId) return;

        //  终态分支经路由器对任意会话 entry 生效（后台会话也归一化，不再仅活跃会话）
        applyConversationEvent(data.conversationId, (entry) => {
          entry.assistantMessageId = null;
          entry.conversationRunning = false;
          entry.terminal = true;
          entry.terminalAt = Date.now();
// 终态先清掉仍 loading 的运行态工具占位（避免终态后残留 loading 占位）
          entry.messages = entry.messages.filter(
            (m) => !(m.id.startsWith('running-tool:') && m.status === 'loading'),
          );
          entry.messages = markRunningMessagesAbortedInList(entry.messages);
        });

        if (data.conversationId === conversationIdRef.current) {
          // 取消回复后静默刷新当前会话，从 DB 恢复权威消息/快照状态（仅活跃触发）
          // 携带 suppressActiveRunResume（防手动取消 loading 复活/挂起），防止主进程
          //   runMainAgent 退出前 conv:get-messages 附加的陈旧 loading 消息复活 streaming/sending
          void loadConversationMessages(data.conversationId, {
            silent: true,
            suppressActiveRunResume: true,
          });
        }

        finishReply(data.conversationId);
        // ：终态时机 opportunistic 驱逐
        sweepRuntimeStore();
      },
    );
    cleanups.push(unsubAborted);

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
// 卸载清理投影节流定时器（防卸载后 setState）
      if (projectionTimerRef.current !== null) {
        window.clearTimeout(projectionTimerRef.current);
        projectionTimerRef.current = null;
      }
      projectionDirtyRef.current = false;
    };
  }, [reportChatError, switchConversation, markWaiting]);

  // 初始加载对话列表 + v2恢复方案：自动恢复上次活跃对话
  useEffect(() => {
    if (!projectsReady) return;
    const init = async () => {
      // 1. 先加载对话列表（确保 switchConversation 时列表已就绪）
      const initialList = await loadConversations();
      setHistoryReady(true);

      // 2. 获取上次活跃对话ID
      if (window.electronAPI?.conversations?.getRestoreConversationId) {
        try {
          const restoredId = new URLSearchParams(window.location.hash.slice(1)).get('conversationId')
            ?? await window.electronAPI.conversations.getRestoreConversationId();
          // 3. 验证对话ID有效性（对话可能已被删除）
          if (restoredId && window.electronAPI) {
            // 复用首次读取。期间的删除事件也会从列表中移除会话。
            const conversationExists = initialList?.some(c => c.id === restoredId);
            if (conversationExists && navigationRef.current === 0 && !conversationIdRef.current) {
              switchConversation(restoredId);
              return; // 恢复成功，跳过后续
            }
          }
        } catch (err) {
          console.warn('[useChat] 恢复对话失败，退化为列表:', err);
        }
      }

      // 4. 无恢复ID或恢复失败 → 场景C退化：显示对话列表
      // conversationId 保持 null，前端自然显示列表
    };

    void init();
  }, [loadConversations, switchConversation, projectsReady]);

  // ============================================================
  // 窗口/页面激活对账（visibilitychange + focus 双入口）
  //   IPC 事件丢失/订阅时序空窗导致前端停留旧态时的兜底：激活即对当前活跃会话
  //   做一次幂等对账（严禁无条件全量重载、严禁与 streaming 竞争的直写 setMessages）：
  //   - 消息对账走 loadConversationMessages(id, { silent: true })，复用其内部
  //     loadSeq 串行化 + conversationIdRef 闭包守卫（原有守卫链，不另起炉灶）
  //   - 对账指纹权威比对：先取 conv:list 权威列表（受②③
  //     节流；不读 messages 表），以【权威记录】计算指纹并与上次对账指纹 + 本地态
  //     双重比对——权威未变且本地与权威一致 → 跳过（不写状态、不重载消息，非每次
  //     focus 强制全量刷新）；权威变化或本地偏差（如卡死 isRunning=true 而权威
  //     is_running=0）→ 应用权威列表 + 静默重载消息（卡死态自愈）。
  //   防重复三重去重：
  //   ① 状态指纹（权威化）：权威态指纹与上次对账一致 且 本地态与权威一致 → 跳过
  //   ② 最小间隔节流：距上次对账触发 <2s → 跳过（同步节流权威探针，防 focus 风暴）
  //   ③ in-flight 去重：上次激活对账加载未完成 → 跳过
  // ============================================================
  useEffect(() => {
    const ACTIVATION_RECONCILE_MIN_INTERVAL_MS = 2000;
    const reconcileOnActivate = () => {
      if (!historyReady || switchingHistory.current) return;
      const state = activationReconcileStateRef.current;
      // 去重②：激活对账最小间隔节流（≥2s；同时节流权威探针 conv:list，防 focus 风暴）
      if (Date.now() - state.lastAt < ACTIVATION_RECONCILE_MIN_INTERVAL_MS) return;
      // 去重③：in-flight 去重——同一会话进行中的对账未完成不重复发起
      if (state.inFlight) return;
      const conversationId = conversationIdRef.current;
      if (!conversationId) {
        // 空项目也可能新增会话，按相同的激活节流间隔重查当前范围。
        state.fingerprint = 'no-active-conversation';
        state.lastAt = Date.now();
        state.inFlight = true;
        // 会话列表刷新（列表态对账）
        void loadConversations().finally(() => { state.inFlight = false; });
        return;
      }
      // 对账指纹采用主进程权威比对（不以渲染层自身列表自比对）。
      //   每次对账先取权威列表（conv:list 轻量探针，受②③节流），以权威记录计算
      //   指纹，与上次对账指纹 + 本地态双重比对后决策——
      //   ① 权威指纹未变 且 本地态与权威一致 → 跳过（不写状态、不重载消息；
      //      合法运行中 updatedAt/is_running 稳定，同样跳过）；
      //   ② 权威指纹变化（后台完成/取消链路 DB is_running 复位等）或本地与权威
      //      偏差（卡死 isRunning=true 而权威已复位）→ 应用权威列表 + 静默重载
      //      消息（自愈）。取消链路 setConversationRunning 不更新 updated_at 的
      //      "指纹冻结"缺陷因指纹来源改为权威 is_running 而消除。
      state.lastAt = Date.now();
      state.inFlight = true;
      void (async () => {
        try {
          if (!window.electronAPI) return;
          const request = historyRequest.current;
          const authoritativeList = await readHistory(historyScope.current);
          if (request !== historyRequest.current || conversationIdRef.current !== conversationId) return;
          const authoritativeActive = authoritativeList.find(
            (c) => c.id === conversationId,
          );
          const localActive = conversationsRef.current.find(
            (c) => c.id === conversationId,
          );
          const fingerprint = authoritativeActive
            ? `${conversationId}|${authoritativeActive.isRunning}|${!!authoritativeActive.awaitingAnswer}|${authoritativeActive.updatedAt}`
            : `${conversationId}|absent-in-authority`;
          const localMatchesAuthority = Boolean(
            localActive
              && authoritativeActive
              && localActive.isRunning === authoritativeActive.isRunning
              && !!localActive.awaitingAnswer === !!authoritativeActive.awaitingAnswer
              && localActive.updatedAt === authoritativeActive.updatedAt,
          );
          // 去重①（权威化）：权威指纹与上次对账一致 且 本地态与权威一致 → 无偏差跳过
          const current = conversationsRef.current;
          if (current.length !== authoritativeList.length || authoritativeList.some((row, i) => {
            const previous = current[i];
            return row.id !== previous.id || row.projectId !== previous.projectId || row.projectName !== previous.projectName ||
              row.title !== previous.title || row.isRunning !== previous.isRunning ||
              !!row.awaitingAnswer !== !!previous.awaitingAnswer || row.updatedAt !== previous.updatedAt;
          })) setConversations(authoritativeList);
          if (fingerprint === state.fingerprint && localMatchesAuthority) return;
          state.fingerprint = fingerprint;
          // 幂等对账：复用 loadConversationMessages 守卫链（loadSeq 串行化 + conversationIdRef 守卫）
          await loadConversationMessages(conversationId, { silent: true });
        } catch {
          // 权威探针/对账失败静默（下次激活经②节流重试）
        } finally {
          activationReconcileStateRef.current.inFlight = false;
        }
      })();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') reconcileOnActivate();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', reconcileOnActivate);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', reconcileOnActivate);
    };
  }, [historyReady, loadConversationMessages, loadConversations]);

// 组件卸载时清理 200ms 节流定时器，避免内存泄漏
  useEffect(() => {
    return () => {
      clearConversationNavigationReloadTimeout();
    };
  }, [clearConversationNavigationReloadTimeout]);

  // ============================================================
  // 运行态存储内存管理：列表驱动驱逐
  //   会话列表中已不存在的会话 → store 条目驱逐
  //   + 终态 LRU 清扫（sweepRuntimeStore 三道闸门，见定义处）
  // ============================================================
  useEffect(() => {
    // 项目列表只包含一部分对话。仅全量结果可以作为会话已删除的依据。
    if (filter) {
      sweepRuntimeStore();
      return;
    }
    const validConvIds = new Set(conversations.map((c) => c.id));
    for (const id of Array.from(conversationRuntimeStoreRef.current.keys())) {
      if (!validConvIds.has(id)) {
        conversationRuntimeStoreRef.current.delete(id);
      }
    }
    sweepRuntimeStore();
  }, [conversations, filter, sweepRuntimeStore]);

  return {
    messages,
    /** 消息加载过渡态，供 ChatArea 显示 Spin */
    messageLoading,
    historyReady,
    filter,
    selectHistory,
    conversationId,
    conversations,
/** per-conversation：基于 conversationId 的派生 streaming 状态 */
    isStreaming: Boolean(conversationId && streamingConversationIds.has(conversationId)),
    error,
    sendMessage,
    abortChat,
    expireQuestion,
    /** 取消待收口标记查询（取消已发起、前序 chat:send promise 尚未 settle） */
    isConversationCancelPendingSettle,
    /** 订阅取消待收口"可重发"通知（参数=已收口会话 ID，返回退订函数） */
    onCancelPendingSettleReissue,
    createConversation,
    /** 新建对话前置检查（全局变量为空时需弹框选择方案） */
    prepareNewConversation,
    deleteConversation,
    /** 清理对话（会话批量清理） */
    cleanupConversations,
    switchConversation,
    renameConversation,
    /** 守卫 + 状态相关 */
    /** 守卫 2：是否在等待对话发送结果 */
    /** 守卫 3 helper：当前活跃会话是否在发送中 */
    isConversationSending,
    /** 守卫 5 helper：当前活跃会话是否在运行 */
    isConversationRunning,
    /** 守卫 4：上传中文件数量（当前为 0，预留接口） */
    /** 步骤 2：是否显示"滚动到底部"按钮 */
    showScrollToBottom,
    setShowScrollToBottom,
/** 滚动收敛：打开/切换对话的贴底收敛信号（递增；ChatArea 据此启动收敛事务） */
    scrollSettleTick,
    /** 步骤 1：已完成工具调用 ID 集合 ref */
    /** 步骤 2 关联：粘底滚动开关 ref */
    stickToBottomRef,
    clearError: () => setError(null),
  };
}
