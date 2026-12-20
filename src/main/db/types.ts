/**
 * Delepi 数据库共享类型定义
 * 从 repository.ts 提取，集中管理所有数据访问层类型
 */

import type { ChatAttachment, ChatContentPart } from '@shared/types/chat';

// ============================================================
// 基础类型别名
// ============================================================

export type MessageRole = 'user' | 'assistant' | 'tool';

// ============================================================
// Assistant 消息 segments 分段结构
//   - reasoning：推理段（累积在 onThinking 回调中）
//   - tool_call：工具调用段（含 toolCallId 字段，索引 toolCalls 数组条目）
// 此处使用本地类型别名（与 main-agent.ts 的 AssistantMessageSegment 定义保持一致），
//   message-filter.ts 位于渲染端，主进程无法直接引用其类型。
// ============================================================
export type AssistantMessageSegment =
  | { id: string; type: 'reasoning'; text: string }
  | { id: string; type: 'tool_call'; toolCallId: string };

// ============================================================
// 记录接口
// ============================================================

export interface ConversationRecord {
  id: string;
  projectId: string | null;
  projectName: string | null;
  title: string;
  isRunning: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredMessageRecord {
  id: string;
  conversationId: string;
  seq: number;
  role: MessageRole;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ContextCompressionRecord {
  id: string;
  conversationId: string;
  maxMessageSeq: number;
  contextText: string;
}

export interface RendererChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  /** 持久化稳定次序键（messages.seq，同批 created_at 同值时排序依据） */
  seq?: number;
  thinking?: string;
// Assistant 消息分段结构
//   持久化在 messages.payload_json.segments 中，由 insertMessage 写入，
  //   由 listRendererMessages（本函数）读出
  segments?: AssistantMessageSegment[];
  /**
   * 历史消息附件回显:user 消息携带的附件元数据列表
   * 来自 payload.attachments（持久化在 messages 表的 payload_json 中）
   * - 仅 user 角色可能有附件
   * - assistant/tool 角色此字段为 undefined
   */
  attachments?: ChatAttachment[];
  toolCalls?: Array<{
    callId: string;
    name: string;
    arguments: string;
    result?: string;
    status: 'loading' | 'success' | 'error';
    startedAt?: string;
    finishedAt?: string;
    isError?: boolean;
    isDelegatedExecutor?: boolean;
  }>;
  toolCall?: {
    callId: string;
    name: string;
    arguments: string;
    result?: string;
    status: 'loading' | 'success' | 'error';
    startedAt?: string;
    finishedAt?: string;
    isError?: boolean;
    isDelegatedExecutor?: boolean;
  };
  status: 'success';
  createdAt: string;
  source?: 'main' | 'executor';
}
