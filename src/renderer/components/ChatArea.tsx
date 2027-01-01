/**
 * ChatArea 聊天区域组件
 * 
 *
 * 适配层：
 * - 粘底滚动开关 stickToBottomRef 由 useChat 拥有并管理
 * - 切换会话时 useChat.switchConversation 已重置 stickToBottomRef=true
 */

import { createContext, memo, use, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { Actions, Bubble } from '@ant-design/x';
import type { BubbleItemType } from '@ant-design/x';
import { Button, Input, message, Spin, theme } from 'antd';
import {
  BranchesOutlined,
  SearchOutlined,
  ArrowDownOutlined,
  QuestionCircleOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { ChatMessageContent } from './ChatMessageContent';
import { ChatQuestion } from './ChatQuestion';
import { DelegateBatch } from './DelegateBatch';
import { delegateTaskOutput, type TimelineMessage } from '../lib/delegate-timeline';
import { isDelegatedExecutorToolCall, isMemoryAction } from '../lib/task-output';
import type { ToolSummary } from './ChatMessageContent';
import { ToolCallGroupCard, resolveToolGroupStatus } from './ToolCallGroupCard';
import type { ChatMessage } from '../hooks/useChat';
import { alignInList, useFollowBottom } from '../hooks/useFollowBottom';
import type { ExecutorTaskChatMessage } from '../lib/executor-record-messages';

// ============================================================
// executor 任务记录虚拟消息时间线合并（数据源为 useExecutorTaskRecords）
// 合并算法（existingToolCallIds 去重 + time→seq→id 三级稳定排序）原样保留；
// 虚拟消息构造职责移至 lib/executor-record-messages（buildExecutorTaskMessages）
// ============================================================

/**
 * 解析时间戳（无效值返回正无穷，保持向后兼容）
 * @param value ISO 时间字符串
 */
function parseTimelineTime(value: string | undefined | null): number {
  if (!value) {
    return Number.POSITIVE_INFINITY;
  }
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
}

/**
 * 把虚拟消息（executor 任务记录）合并到 messages 时间线
 * 算法：
 * 1. existingToolCallIds 去重：真实 tool 消息已存在的 callId 虚拟消息让位
 *    （真实 tool.message.created 到达后，运行中任务卡自然切换为既有 Result 渲染）
 * 2. 虚拟消息按 createdAt 排序（time → seq → id 三级稳定排序）
 * 3. 遍历 messages，按时间戳把虚拟消息插入到合适位置
 * 4. 末尾追加剩余虚拟消息
 * @param messages 主消息流（按 createdAt 自然顺序）
 * @param virtualMessages 虚拟消息（useExecutorTaskRecords → buildExecutorTaskMessages 产物，
 *                        调用方已按当前会话过滤）
 * @returns 合并后的消息流（时间线）
 */
export function mergeVirtualMessagesIntoTimeline(
  messages: ChatMessage[],
  virtualMessages: ChatMessage[],
): ChatMessage[] {
  if (!virtualMessages.length) return messages;
  const existingToolCallIds = new Set(
    messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.toolCall?.callId)
      .filter((callId): callId is string => Boolean(callId)),
  );
  const snapshotMessages = virtualMessages
    .filter((message) => {
      const callId = message.toolCall?.callId;
      return !callId || !existingToolCallIds.has(callId);
    });
  if (snapshotMessages.length === 0) {
    return messages;
  }

  // 三级稳定排序：time → seq（持久化稳定次序键，同批 created_at 同值时排序依据）
  //   → id 字典序（最终兜底：无 seq 的虚拟快照消息）
  const seqOf = (message: ChatMessage): number =>
    typeof message.seq === 'number' ? message.seq : Number.MAX_SAFE_INTEGER;
  const sortedSnapshots = [...snapshotMessages].sort((left, right) => {
    const timeCompare = parseTimelineTime(left.createdAt) - parseTimelineTime(right.createdAt);
    if (timeCompare !== 0) {
      return timeCompare;
    }
    const seqCompare = seqOf(left) - seqOf(right);
    if (seqCompare !== 0) {
      return seqCompare;
    }
    return left.id.localeCompare(right.id);
  });

  const timeline: ChatMessage[] = [];
  let snapshotIndex = 0;

  for (const message of messages) {
    const messageTime = parseTimelineTime(message.createdAt);
    while (
      snapshotIndex < sortedSnapshots.length &&
      parseTimelineTime(sortedSnapshots[snapshotIndex].createdAt) < messageTime
    ) {
      timeline.push(sortedSnapshots[snapshotIndex]);
      snapshotIndex += 1;
    }

    timeline.push(message);
  }

  return [...timeline, ...sortedSnapshots.slice(snapshotIndex)];
}

// ============================================================
  // 小工具调用折叠聚合（渲染层单元化，零数据层改动）
//   - 任意数量（含单个）的连续【小工具】调用（tool 消息、无 executorTask 徽标、非委派工具调用）
//     均折叠为单一分组容器（阈值 1，单个工具同样折叠为组头）；
//   - 委派任务卡（运行/完成两态）不参与聚合，并作为分组边界（中断连续 run）；
//   - TOOL_CALL_GROUP_ENABLED=false 时单元化退化为全部单条（单点回滚开关）。
// ============================================================

/** 小工具折叠聚合开关：置 false 时退化为全部单条展示 */
export const TOOL_CALL_GROUP_ENABLED = true;

/** 折叠阈值：连续 run 长度 ≥1 即折叠为分组容器（单个工具调用同样折叠为组头） */
export const TOOL_CALL_GROUP_MIN_COUNT = 1;

type ToolCallRenderUnit =
  | { kind: 'single'; key: string; message: ChatMessage }
  | { kind: 'tool-group'; key: string; messages: ChatMessage[] };

/**
 * 小工具消息判定（分组入组条件，全部满足才可入组）：
 * 1. role==='tool'；
 * 2. 不带 executorTask 徽标（排除运行中/存续的委派任务虚拟消息）；
 * 3. 存在 toolCall；
 * 4. 非委派工具调用（排除 isDelegatedExecutor===true / name==='delegate_executor'）。
 */
function isSmallToolMessage(message: ChatMessage): boolean {
  if (message.role !== 'tool') return false;
  if ((message as ExecutorTaskChatMessage).executorTask) return false; // 运行中/存续委派任务卡
  if (!message.toolCall) return false;
  if (message.toolCall.name === 'ask_user') return false;
  if (isMemoryAction(message.toolCall.name) || isDelegatedExecutorToolCall(message.toolCall)) return false;     // 委派任务（两态）
  return true;
}

/* 委派消息判定（仅用于渲染层头像角色分流；不改变消息数据） */
function isDelegatedToolMessage(message: ChatMessage): boolean {
  if (message.role !== 'tool') return false;
  if ((message as ExecutorTaskChatMessage).executorTask) return true; // 运行期/存续任务卡虚拟消息
  return message.toolCall ? isDelegatedExecutorToolCall(message.toolCall) : false; // 完成态真实消息
}

/**
 * 渲染单元化（单遍扫描）：连续小工具消息累积为 run；run 长度 ≥ 阈值（当前 1）→ 单个
 * 'tool-group' 单元；否则逐条 'single' 单元；其余消息 flush 后作为 'single' 单元
 * 并中断 run（分组边界：user / assistant 思考行 / 委派任务卡 / 结构异常消息）。
 * 开关关闭时退化为全部单条（观感回到改动前）。
 */
export function buildToolCallRenderUnits(messages: ChatMessage[]): ToolCallRenderUnit[] {
  const units: ToolCallRenderUnit[] = [];
  let run: ChatMessage[] = [];
  const flush = () => {
    if (run.length === 0) return;
    if (run.length >= TOOL_CALL_GROUP_MIN_COUNT) {
      units.push({ kind: 'tool-group', key: `tool-group:${run[0].id}`, messages: run });
    } else {
      for (const message of run) units.push({ kind: 'single', key: message.id, message });
    }
    run = [];
  };
  for (const message of messages) {
    // 提问及回答由对应的工具消息呈现，纯调用声明不再占一个空头像。
    if (message.role === 'assistant' && message.toolCalls?.length && message.toolCalls.every(call => call.name === 'ask_user') &&
        !message.content.trim() && !message.thinking?.trim() &&
        !message.segments?.some(segment => segment?.type === 'reasoning' && segment.text?.trim())) continue;
    if (TOOL_CALL_GROUP_ENABLED && isSmallToolMessage(message)) { run.push(message); continue; }
    flush();
    units.push({ kind: 'single', key: message.id, message });
  }
  flush();
  return units;
}

interface ChatAreaProps {
  messages: TimelineMessage[];
  activeQuestionId?: string;
  questionRef?: React.RefObject<(() => void) | null>;
  /**
   * executor 任务卡面板上下文透传（onOpenPanel 打开右栏 +
   * activeDelegateCallId 判定按钮激活态）；不传时 ChatMessageContent 内任务卡按钮
   * 仍可复制路径调用（无面板联动）
   */
  executorPanel?: {
    onOpenPanel: (delegateCallId: string) => void;
    activeDelegateCallId: string | null;
  };
  /**
    * 当前活跃会话 ID
   * 用于过滤虚拟消息（避免跨会话污染）
   */
  conversationId?: string | null;
  messageListRef?: React.RefObject<HTMLDivElement | null>;
  stickToBottomRef?: React.MutableRefObject<boolean>;
  /** 向下箭头按钮可见性 */
  showScrollToBottom?: boolean;
  /** 向上回调：ChatArea 内部判定后通过此回调通知 useChat */
  onShowScrollToBottomChange?: (show: boolean) => void;
/** 滚动收敛：打开/切换对话触发的贴底收敛信号（递增；初值 0 不触发） */
  scrollSettleTick?: number;
  messageLoading?: boolean;
  emptyState?: ReactNode;
  children?: ReactNode;
  /**
   * 
   * 工具摘要列表，用于把 toolCall.name 解析为 displayName。
   * 对应 的 config?.tools。
   * - 不传时 ChatMessageContent 内部降级到 pickTaskTitleFromArguments || toolName 行为
   */
  toolSummaries?: ToolSummary[];
}

// Bubble.List 在 items 变化时为整页重建上下文。流式正文和任务卡按 ID 取当前值，
// 同一条消息的角色、状态和样式未变时可以复用外层气泡。
const StreamingMessages = createContext<readonly TimelineMessage[]>([]);

function LiveMessage(props: ComponentProps<typeof ChatMessageContent>) {
  const message: TimelineMessage = props.message;
  const current = message.status === 'loading' || message.batch
    ? use(StreamingMessages).find(row => row.id === message.id) ?? message
    : message;
  return current.batch
    ? <DelegateBatch items={current.batch} executorPanel={props.executorPanel} />
    : <ChatMessageContent {...props} message={current} />;
}

const MessageList = memo(Bubble.List, (prev, next) =>
  prev.role === next.role && prev.autoScroll === next.autoScroll &&
  prev.items.length === next.items.length && prev.items.every((item, i) => item === next.items[i]));

export const ChatArea = memo(function ChatArea({
  messages: mergedMessages,
  activeQuestionId,
  questionRef,
  executorPanel,
  conversationId,
  messageListRef,
  stickToBottomRef,
  showScrollToBottom = false,
  onShowScrollToBottomChange,
  scrollSettleTick = 0,
  messageLoading = false,
  emptyState,
  toolSummaries,
}: ChatAreaProps): ReactElement {
  const { token } = theme.useToken();
  const internalScrollRef = useRef<HTMLDivElement | null>(null);
  const internalStickRef = useRef(true);
  const scrollRef = messageListRef ?? internalScrollRef;
  const stickRef = stickToBottomRef ?? internalStickRef;
/** item 引用缓存（单元粒度）：单元内消息引用未变 ⇒ item 全部派生字段未变 ⇒ 复用整 item（extraInfo 随之稳定） */
  const bubbleItemCacheRef = useRef(new Map<string, BubbleItemType>());

  // 阅读历史时，离开最新一页或离开视口底部均可跳到最新消息。
  const pageSize = 48;
  const [anchor, setAnchor] = useState<{ id: string; index: number; toTop?: boolean } | null>(null);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const tail = Math.max(0, mergedMessages.length - pageSize);
  const start = !anchor ? tail : mergedMessages[anchor.index]?.id === anchor.id ? anchor.index
    : Math.max(0, mergedMessages.findIndex(item => item.id === anchor.id));
  const end = Math.min(mergedMessages.length, start + pageSize);
  const visibleMessages = useMemo(() => mergedMessages.slice(start, end), [mergedMessages, start, end]);
  const changeFollow = useCallback((follow: boolean) => {
    // 历史页的底部不一定是会话的底部。检索到末尾不足一页时也保留命中位置。
    if (follow === stickRef.current || (follow && anchor && start !== tail)) return;
    stickRef.current = follow;
    onShowScrollToBottomChange?.(!follow);
    if (follow) setAnchor(null);
    else if (!anchor && mergedMessages[start]) setAnchor({ id: mergedMessages[start].id, index: start });
  }, [anchor, start, tail, mergedMessages, stickRef, onShowScrollToBottomChange]);
  const { contentRef, endRef, scrollToBottom, scrollToItem } = useFollowBottom(scrollRef, stickRef, changeFollow);

  const showPage = useCallback((index: number | null) => {
    stickRef.current = index === null;
    onShowScrollToBottomChange?.(index !== null);
    setAnchor(index === null ? null : { id: mergedMessages[index]!.id, index, toTop: true });
    if (index === null && !anchor) scrollToBottom();
  }, [anchor, mergedMessages, onShowScrollToBottomChange, scrollToBottom, stickRef]);

  // 主动发送或切换会话时 useChat 会恢复跟随。等最新一页挂载后再定位。
  useLayoutEffect(() => {
    if (stickRef.current) {
      if (anchor) setAnchor(null);
      else scrollToBottom();
    } else if (anchor?.toTop) {
      alignInList(contentRef.current, 'start');
    }
  }, [anchor, scrollSettleTick, showScrollToBottom, contentRef, stickRef, scrollToBottom]);

  useImperativeHandle(questionRef, () => () => {
    if (!activeQuestionId) return;
    // 先切回最新一页，再聚焦待回答的问题。
    showPage(null);
    requestAnimationFrame(() => {
      const form = contentRef.current?.querySelector('.chat-question[data-state="pending"]');
      if (!form) return;
      scrollToItem(form);
      const field = form.querySelector<HTMLElement>('textarea') ?? form.querySelector<HTMLElement>('input:checked')
        ?? form.querySelector<HTMLElement>('input');
      field?.focus({ preventScroll: true });
    });
  }, [activeQuestionId, showPage, contentRef, scrollToItem]);

  const search = useCallback((backwards: boolean) => {
    const term = query.trim().toLocaleLowerCase();
    if (!term) return;
    const count = mergedMessages.length;
    for (let i = 1; i <= count; i++) {
      const index = ((anchor ? start : backwards ? count : -1) + (backwards ? -i : i) + count) % count;
      const m = mergedMessages[index]!;
      if (m.content?.toLocaleLowerCase().includes(term) ||
          m.batch?.some(task => {
            const { title, group, member, body } = delegateTaskOutput(task);
            return [title, group, member, body, task.message?.content].some(text => text?.toLocaleLowerCase().includes(term));
          }) ||
          m.attachments?.some(a => a.name.toLocaleLowerCase().includes(term))) {
        showPage(index);
        return;
      }
    }
    void message.info('当前对话没有匹配的消息');
  }, [anchor, mergedMessages, query, showPage, start]);
  useEffect(() => {
    const find = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector('[role="dialog"]')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setFinding(true);
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.history-search input')?.select());
      }
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);

  const renderUserMessageFooter = useCallback(
    (
      _content: unknown,
      info: { extraInfo?: { message?: ChatMessage } },
    ) => {
      const message = info.extraInfo?.message;

      if (!message || message.role !== 'user' || message.status === 'local') {
        return null;
      }

      const text = message.content?.trim();
      if (!text) {
        return null;
      }

      return (
        <Actions.Copy
          className="chat-user-copy-action"
          text={text}
          aria-label="复制"
        />
      );
    },
    [],
  );

// 三色头像 roleConfig
  // 
  // 每个 role 增加 contentRender 函数，从 bubbleItem.extraInfo.message 读取 message，
  // 并调用 ChatMessageContent 渲染。
  const roleConfig = useMemo(
    () => ({
      ai: {
        placement: 'start' as const,
        avatar: <span className="message-avatar" aria-label="助手">
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3v3M5 12H3v3h2m14-3h2v3h-2" />
            <rect x="5" y="6" width="14" height="13" rx="5" />
            <path d="M9 11.5v2m6-2v2" />
          </svg>
        </span>,
        variant: 'borderless' as const,
        contentRender: (
          _content: unknown,
          info: { extraInfo?: { message?: ChatMessage } },
        ) => (
          <LiveMessage
            message={info.extraInfo?.message as ChatMessage}
            toolSummaries={toolSummaries}
            conversationId={conversationId ?? null}
            executorPanel={executorPanel}
          />
        ),
      },
      user: {
        placement: 'end' as const,
        className: 'chat-user-bubble',
        classNames: {
          content: 'chat-user-bubble-content',
          footer: 'chat-user-bubble-footer',
        },
        variant: 'borderless' as const,
        footer: renderUserMessageFooter,
        footerPlacement: 'outer-end' as const,
        contentRender: (
          _content: unknown,
          info: { extraInfo?: { message?: ChatMessage } },
        ) => (
          <ChatMessageContent
            message={info.extraInfo?.message as ChatMessage}
            toolSummaries={toolSummaries}
            conversationId={conversationId ?? null}
            executorPanel={executorPanel}
          />
        ),
      },
      tool: {
        placement: 'start' as const,
        avatar: <span className="message-avatar tool"><ToolOutlined /></span>,
        variant: 'borderless' as const,
        contentRender: (
          _content: unknown,
          info: { extraInfo?: { message?: ChatMessage } },
        ) => (
          <ChatMessageContent
            message={info.extraInfo?.message as ChatMessage}
            toolSummaries={toolSummaries}
            conversationId={conversationId ?? null}
            executorPanel={executorPanel}
          />
        ),
      },
      question: {
        placement: 'start' as const,
        avatar: <span className="message-avatar"><QuestionCircleOutlined /></span>,
        variant: 'borderless' as const,
        contentRender: (_: unknown, info: { extraInfo?: { message?: ChatMessage } }) => (
          <ChatQuestion message={info.extraInfo?.message as ChatMessage}
            conversationId={conversationId} activeId={activeQuestionId} />
        ),
      },
      'tool-group': {
        placement: 'start' as const,
        variant: 'borderless' as const,
        contentRender: (
          _content: unknown,
          info: { extraInfo?: { toolGroupMessages?: ChatMessage[] } },
        ) => (
          <ToolCallGroupCard
            messages={info.extraInfo?.toolGroupMessages ?? []}
            toolSummaries={toolSummaries}
            conversationId={conversationId ?? null}
            executorPanel={executorPanel}
          />
        ),
      },
      /* delegate 角色段（头像 var(--dpl-color-delegate) + BranchesOutlined） */
      delegate: {
        placement: 'start' as const,
        avatar: <span className="message-avatar delegate"><BranchesOutlined /></span>,
        variant: 'borderless' as const,
        contentRender: (
          _content: unknown,
          info: { extraInfo?: { message?: TimelineMessage } },
        ) => (
          <LiveMessage
            message={info.extraInfo?.message as ChatMessage}
            toolSummaries={toolSummaries}
            conversationId={conversationId ?? null}
            executorPanel={executorPanel}
          />
        ),
      },
    }),
// roleConfig 依赖：useMemo 体内仅引用 toolSummaries/conversationId/renderUserMessageFooter/executorPanel；
    //   虚拟消息仍经 props 参与 mergedMessages（投影链零改动），仅不再无谓重建 roleConfig
    [toolSummaries, conversationId, renderUserMessageFooter, executorPanel, activeQuestionId],
  );

  // 
  // bubbleItem.content 设为空字符串占位（contentRender 接管渲染）：
  // - 单条消息：通过 extraInfo.message 把 message 传给 contentRender；
  // - 小工具分组单元（连续 ≥2 个小工具调用）：通过 extraInfo.toolGroupMessages 传给 ToolCallGroupCard。
  const bubbleItems: BubbleItemType[] = useMemo(() => {
    const cache = bubbleItemCacheRef.current;
    const seen = new Set<string>();
    const items = buildToolCallRenderUnits(visibleMessages).map((unit) => {
      seen.add(unit.key);
      if (unit.kind === 'tool-group') {
        const run = unit.messages;
        const cached = cache.get(unit.key);
        const cachedRun = (cached?.extraInfo as { toolGroupMessages?: ChatMessage[] } | undefined)
          ?.toolGroupMessages;
        if (
          cached &&
          cachedRun &&
          cachedRun.length === run.length &&
          cachedRun.every((message, index) => message === run[index])
        ) {
          return cached;   // 组内消息引用逐项未变 → 整 item 复用（key/role/content/extraInfo/status/streaming 全部未变）
        }
        const item: BubbleItemType = {
          key: unit.key,
          role: 'tool-group' as BubbleItemType['role'],
          content: ' ',
          extraInfo: { toolGroupMessages: run },
          status: resolveToolGroupStatus(run),
          streaming: false,
        };
        cache.set(unit.key, item);
        return item;
      } else {
        const msg = unit.message;
        const cached = cache.get(unit.key);
        if (cached && (cached.extraInfo as { message?: ChatMessage } | undefined)?.message === msg) {
          return cached;   // 消息对象引用未变 → 整 item 复用（key/role/content/extraInfo/status/streaming 全部未变）
        }
        const question = msg.role === 'tool' && msg.toolCall?.name === 'ask_user';
        const item: BubbleItemType = {
          key: msg.id,
          ...(question ? { className: 'chat-question-bubble' } :
            (msg as TimelineMessage).batch ? { className: 'delegate-batch-bubble' } :
            msg.role === 'tool' && msg.toolCall && isMemoryAction(msg.toolCall.name)
            ? { className: 'memory-bubble' } : {}),
          role: (question ? 'question' : msg.role === 'assistant'
            ? 'ai'
            : isDelegatedToolMessage(msg) ? 'delegate' : msg.role) as BubbleItemType['role'],
          content: msg.role === 'user' ? msg.content : msg.content || ' ',
          extraInfo: { message: msg },
          status: msg.status,
          streaming: msg.role === 'assistant' && msg.status === 'loading',
        };
        if ((item.role === 'ai' || item.role === 'delegate') &&
            (item.status === 'loading' || (msg as TimelineMessage).batch) &&
            cached?.role === item.role && cached.status === item.status && cached.className === item.className) {
          return cached;
        }
        cache.set(unit.key, item);
        return item;
      }
    });
    // 防泄漏：清除已不存在的单元缓存（会话切换/消息删除后旧单元 key 全清，上界=当前会话单元数）
    for (const key of Array.from(cache.keys())) {
      if (!seen.has(key)) cache.delete(key);
    }
    return items;
  }, [visibleMessages]);

// showEmpty 判定使用合并后消息列表
// 如果只有虚拟消息（无主消息）也视为非空（避免空状态闪烁）
  const showEmpty = mergedMessages.length === 0;

  const canJump = showScrollToBottom && !messageLoading && !showEmpty;
  const [revealJump, setRevealJump] = useState(false);
  const hideJumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealLatest = useCallback(() => {
    if (hideJumpTimer.current !== null) clearTimeout(hideJumpTimer.current);
    setRevealJump(true);
    hideJumpTimer.current = setTimeout(() => {
      hideJumpTimer.current = null;
      setRevealJump(false);
    }, 3000);
  }, []);
  useEffect(() => {
    if (canJump) revealLatest();
    else setRevealJump(false);
    return () => {
      if (hideJumpTimer.current !== null) clearTimeout(hideJumpTimer.current);
    };
  }, [canJump, revealLatest, scrollSettleTick]);

  return (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        position: 'relative',
        background: token.colorBgContainer,
      }}
    >
      {!messageLoading && !showEmpty && <div className="timeline-controls">
        {finding ? <div className="history-search">
          <Input size="small" autoFocus placeholder="查找消息或附件名" value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape') { e.stopPropagation(); setFinding(false); }
              if (e.key === 'Enter') search(!e.shiftKey);
            }} />
          <Button size="small" type="text" onClick={() => search(true)}>上一条</Button>
          <Button size="small" type="text" onClick={() => search(false)}>下一条</Button>
          <Button size="small" type="text" onClick={() => setFinding(false)}>关闭</Button>
        </div> : <>
          {(tail > 0 || (anchor && start > 0)) && <>
            <Button type="text" size="small" disabled={start === 0} onClick={() => showPage(Math.max(0, start - pageSize))}>较早消息</Button>
            <span>{start + 1}–{end} / {mergedMessages.length}</span>
            <Button type="text" size="small" disabled={end >= mergedMessages.length} onClick={() => showPage(Math.min(tail, end))}>较新消息</Button>
            {anchor && <Button type="link" size="small" onClick={() => showPage(null)}>回到最新</Button>}
          </>}
          <Button type="text" size="small" icon={<SearchOutlined />} aria-label="查找消息" title="查找消息 (Ctrl+F)"
            onClick={() => setFinding(true)} />
        </>}
      </div>}
      <div
        ref={scrollRef}
        className="timeline-scroll"
        onScroll={() => {
          if (canJump) revealLatest();
        }}
        onPointerMove={canJump && !revealJump ? revealLatest : undefined}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overflowAnchor: anchor ? 'auto' : 'none',
          overflowX: 'hidden',
          overscrollBehavior: 'contain',
          paddingInline: 'clamp(0.75rem, 4%, 1.75rem)',
        }}
      >
      {/* 稳定类名作为 content-visibility 作用域锚（globals.css .chat-message-list） */}
        <div
          ref={contentRef}
          className="chat-message-list"
          style={{
            width: '100%',
            maxWidth: 'clamp(880px, 51vw, 1120px)',
            minHeight: '100%',
            margin: '0 auto',
            paddingTop: '0.75rem',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
      {/* messageLoading 期间显示 Spin 占位，避免空白闪烁 */}
          {messageLoading ? (
            <div
              style={{
                display: 'flex',
                justifyContent: 'center',
                alignItems: 'center',
                height: '100%',
              }}
            >
              <Spin />
            </div>
          ) : showEmpty ? emptyState ?? null : (
            <StreamingMessages.Provider value={visibleMessages}>
              <MessageList items={bubbleItems} role={roleConfig} autoScroll={false} />
            </StreamingMessages.Provider>
          )}
          <div ref={endRef} className="timeline-end" aria-hidden />
        </div>
      </div>
      {canJump && (
        <button type="button" className="scroll-to-bottom-fab"
          data-visible={revealJump}
          aria-label="滚动到底部" title="回到最新消息"
          onClick={() => showPage(null)}>
          <ArrowDownOutlined />
        </button>
      )}
    </div>
  );
});
