/**
 * 流式中 Assistant 消息内存 Map
 *
 * 作用：保存当前正在流式生成的 Assistant 消息，避免 conv:get-messages 时丢失
 * 正在累积但尚未落库的 assistant 消息
 *
 * 本项目侧实现：
 * - key：conversationId（一个会话同时只允许一个正在流式生成的 assistant 消息）
 * - value：当前正在流式累积的 ChatMessage 副本
 * - 写入时机：runMainAgent 流式开始时（emit chat:chunk 前）→ 初始化
 *            流式累积时（emit chat:chunk / chat:thinking）→ 更新 content/thinking
 *            流式结束时（消息落库后）→ 删除
 * - 读取时机：conv:get-messages IPC handler → 在返回的消息列表中追加（若该消息尚未入库）
 *
 * 注意：与 tool 消息 payload 不同，runningAssistantMessages
 * 是 ChatMessage 完整结构，用于前端渲染；tool 消息 payload 承载子智能体执行快照。
 * ChatMessage 类型为本地简化定义（不依赖 renderer 模块），
 * 仅包含 ipc-handlers.ts conv:get-messages 实际使用的字段
 */

/**
 * 流式 Assistant 消息本地简化类型
 * 与 renderer ChatMessage 结构兼容：
 * - id / role / content / thinking / toolCalls / status / createdAt
 * - main 进程只需这些字段做内存 Map + 序列化传给 IPC
 */
export interface RunningAssistantMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  thinking?: string;
  toolCalls?: Array<{
    callId: string;
    name: string;
    arguments: string;
    result?: string;
    status?: 'loading' | 'success' | 'error' | 'abort';
  }>;
  toolCall?: {
    callId: string;
    name: string;
    arguments: string;
    result?: string;
    status?: 'loading' | 'success' | 'error' | 'abort';
  };
  status: 'local' | 'loading' | 'success' | 'error' | 'abort';
  createdAt: string;
  segments?: Array<
    | { id: string; type: 'reasoning'; text: string }
    | { id: string; type: 'tool_call'; toolCallId: string }
  >;
  /** 执行中非委派直调工具调用占位（批次收口与 finally 清除；undefined/[] = 无执行中占位） */
  runningToolPlaceholders?: RunningToolPlaceholder[];
}

/**
 * 执行中非委派工具调用占位（寄生在流式 Assistant 消息快照条目上；纯内存，不持久化）
 */
export interface RunningToolPlaceholder {
  /** 同批任务仍在执行时保留提问或已提交的答复，切回会话可恢复。 */
  questionId?: string;
  result?: string;
  status?: 'success' | 'error';
  /** 工具调用 ID（渲染端占位 id = `running-tool:` + callId 的推导依据） */
  callId: string;
  /** 工具名（如 fs_list / read_file） */
  name: string;
  /** 原始参数 JSON 字符串 */
  arguments: string;
  /** 工具启动时刻（ISO；占位计时起点） */
  startedAt: string;
}

/**
 * 流式 Assistant 消息 Map
 * key: conversationId
 * value: 正在流式累积的 ChatMessage
 */
export const runningAssistantMessages: Map<string, RunningAssistantMessage> = new Map();

/**
 * 初始化/覆盖指定会话的 RunningAssistantMessage 条目
 * 通常在 runMainAgent 流式开始时调用
 * @param conversationId 会话 ID
 * @param message 初始 ChatMessage（status='loading'）
 */
export function setRunningAssistantMessage(
  conversationId: string,
  message: RunningAssistantMessage,
): void {
  runningAssistantMessages.set(conversationId, message);
}

/**
 * 部分更新指定会话的 RunningAssistantMessage 条目
 * 通常在 chat:chunk / chat:thinking 流式累积时调用
 * @param conversationId 会话 ID
 * @param partial 部分字段（content / thinking / toolCalls 等）
 */
export function updateRunningAssistantMessage(
  conversationId: string,
  partial: Partial<RunningAssistantMessage>,
): void {
  const existing = runningAssistantMessages.get(conversationId);
  if (!existing) {
    return;
  }
  runningAssistantMessages.set(conversationId, { ...existing, ...partial });
}

/**
 * 获取指定会话的 RunningAssistantMessage 条目
 * @param conversationId 会话 ID
 * @returns ChatMessage 或 undefined
 */
export function getRunningAssistantMessage(
  conversationId: string,
): RunningAssistantMessage | undefined {
  return runningAssistantMessages.get(conversationId);
}

/**
 * 删除指定会话的 RunningAssistantMessage 条目
 * 通常在流式结束（消息落库后）调用
 * @param conversationId 会话 ID
 */
export function deleteRunningAssistantMessage(conversationId: string): void {
  runningAssistantMessages.delete(conversationId);
}

/**
 * 登记（upsert）指定会话快照条目的一个执行中工具调用占位
 * @param conversationId 会话 ID
 * @param placeholder 占位项
 */
export function registerRunningToolPlaceholder(
  conversationId: string,
  placeholder: RunningToolPlaceholder,
): void {
  const existing = runningAssistantMessages.get(conversationId);
  if (!existing) {
    return;
  }
  const current = existing.runningToolPlaceholders ?? [];
  const hitIndex = current.findIndex((item) => item.callId === placeholder.callId);
  const next = hitIndex !== -1
    ? current.map((item, index) => (index === hitIndex ? placeholder : item))
    : [...current, placeholder];
  runningAssistantMessages.set(conversationId, {
    ...existing,
    runningToolPlaceholders: next,
  });
}

/**
 * 清除指定会话快照条目的全部执行中工具调用占位（批次级全清，幂等）
 * @param conversationId 会话 ID
 */
export function clearRunningToolPlaceholders(conversationId: string): void {
  const existing = runningAssistantMessages.get(conversationId);
  if (!existing || existing.runningToolPlaceholders === undefined) {
    return;
  }
  runningAssistantMessages.set(conversationId, {
    ...existing,
    runningToolPlaceholders: [],
  });
}
