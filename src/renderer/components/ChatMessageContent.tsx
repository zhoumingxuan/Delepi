/**
 * 消息内容渲染分发组件
 * 处理 user / assistant / tool 三种角色消息
 * 执行子智能体进度模式 + 任务标题提取
 *
 * - 工具调用：ToolCallInfo (name/arguments, callId)（协议 function.name/arguments/id 字段映射，见 useChat chat:tool-call）
 * - 附件渲染：实现（Delepi ChatMessage 携带 attachments 字段，历史消息附件回显）
 *   - Image.PreviewGroup + Image lazy loading，单图 320px，多图 152px
 *   - Flex + FileOutlined + 文件名 + size 文件条
 *   - 仅附件无文本：仅显示附件（不渲染「已发送 N 张图片 / N 个附件」摘要气泡）
 * - 渲染组件：RichMarkdown
 *
 * 适配层：
 * - EXECUTOR_TOOL_PROGRESS_PATTERNS / isExecutorToolProgressText 共享定义于 @shared/utils/executor-patterns；
 *   切分函数（splitLoadingToolContentCached / latestToolProgressTextCached）位于 lib/executor-thinking.ts，ToolCallCard 同步使用
 *
 * 适配层：
 * - assistant 空泡过滤（isEmptyAssistantBubble）：当 content.trim() === '' 且无 thinking / toolCalls
 *   且 status !== 'loading' 时直接返回 null，避免渲染空 bubble
 */

import { Button, Flex, Space, Spin, Typography } from 'antd';
import { ThoughtChain } from '@ant-design/x';
import { FileOutlined } from '@ant-design/icons';
import { memo, useEffect, useRef, useState } from 'react';
import { isDelegatedExecutorToolCall, isMemoryAction } from '../lib/task-output';
import { DelegatedResult, MemoryAction } from './TaskOutput';
import { useFileViewer } from './FileViewer';
import { PreviewImage } from './PreviewImage';
import { RichMarkdown } from './RichMarkdown';
import { ThinkingBlock } from './ThinkingBlock';
import type { ToolCallInfo } from './ToolCallCard';
import { ToolCallCard } from './ToolCallCard';
import type { ChatMessage } from '../hooks/useChat';
import type { ChatAttachment } from '@shared/types/chat';
import { isImageContentType } from '@shared/utils/image-type';
import type { AssistantMessageSegment } from '../lib/message-filter';
// 工具显示名解析与 ToolSummary 类型统一由 lib/tool-display-names 提供（ToolCallCard 兜底路径 /
// ToolCallGroupCard 统计路径与本组件主路径同一来源；独立模块避免 ToolCallCard ↔ ChatMessageContent 循环依赖）。
import type { ToolSummary } from '../lib/tool-display-names';
import { resolveToolDisplayName, pickTaskTitleFromArguments } from '../lib/tool-display-names';
export type { ToolSummary } from '../lib/tool-display-names';
export { resolveToolDisplayName, pickTaskTitleFromArguments } from '../lib/tool-display-names';
// executor 进度切分（增量缓存版，cacheKey=callId 级）：thinking/progress 拆分与最新进度行提取
import { latestToolProgressTextCached, splitLoadingToolContentCached } from '../lib/executor-thinking';
import { isEmptyAssistantBubble } from '../lib/message-filter';
import { TaskTime } from '../hooks/useElapsedSeconds';
// executor 任务虚拟消息徽标分发（任务卡=最新一行思考+图标按钮）；
//   EXECUTOR_RECORD_PANEL_ENABLED 纯显示开关（useExecutorTaskRecords 顶部，默认 true）——
//   置 false 即短路回既有渲染（单点回滚）
import { EXECUTOR_RECORD_PANEL_ENABLED } from '../hooks/useExecutorTaskRecords';
import { ExecutorTaskCard } from './ExecutorTaskCard';
import type { ExecutorTaskChatMessage } from '../lib/executor-record-messages';

const USER_TEXT_COLLAPSE_THRESHOLD = 600;

/** 完成态工具结果展开区滚动高度上限（px）：与 ThinkingBlock 展开上限同族，避免展开大 JSON 无限撑高消息流 */
const TOOL_RESULT_EXPANDED_MAX_HEIGHT_PX = 320;

function isJsonString(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function prettyJsonString(value: string): string {
  if (!value) return value;
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getUrlFileName(urlText: string): string {
  try {
    const url = new URL(urlText);
    const name = url.pathname.split('/').filter(Boolean).pop();
    return name ? decodeURIComponent(name) : urlText;
  } catch {
    return urlText;
  }
}

export function collectStructuredFileUrls(value: unknown): {
  imageUrls: string[];
  fileUrls: string[];
} {
  const imageUrls = new Set<string>();
  const fileUrls = new Set<string>();
  const imageFields = new Set(['image_urls']);
  const fileFields = new Set(['file_urls', 'can_openfile_url']);

  const visit = (current: unknown, fieldName?: string) => {
    if (Array.isArray(current)) {
      if (fieldName && imageFields.has(fieldName)) {
        for (const item of current) {
          if (typeof item === 'string') imageUrls.add(item);
        }
      } else if (fieldName && fileFields.has(fieldName)) {
        for (const item of current) {
          if (typeof item === 'string') fileUrls.add(item);
        }
      }

      for (const item of current) {
        visit(item);
      }
      return;
    }

    if (!isRecordValue(current)) {
      return;
    }

    for (const [key, item] of Object.entries(current)) {
      if (typeof item === 'string') {
        if (imageFields.has(key)) imageUrls.add(item);
        if (fileFields.has(key)) fileUrls.add(item);
        continue;
      }

      visit(item, key);
    }
  };

  visit(value);

  return {
    imageUrls: [...imageUrls],
    fileUrls: [...fileUrls].filter((url) => !imageUrls.has(url)),
  };
}

function buildStructuredFilePreviewMarkdown(value: unknown): string {
  const { imageUrls, fileUrls } = collectStructuredFileUrls(value);
  const sections: string[] = [];

  if (imageUrls.length > 0) {
    sections.push(
      imageUrls
        .map((url, index) => `![图片 ${index + 1}](${url})`)
        .join('\n\n'),
    );
  }

  if (fileUrls.length > 0) {
    sections.push(
      fileUrls
        .map((url) => `- [${getUrlFileName(url)}](${url})`)
        .join('\n'),
    );
  }

  return sections.join('\n\n');
}

function renderToolResultContent(
  value: string,
  options?: { includeStructuredFilePreview?: boolean },
): string {
  if (!value) {
    return '空';
  }

  if (isJsonString(value)) {
    const jsonMarkdown = ['```json', prettyJsonString(value), '```'].join('\n');
    return jsonMarkdown;
  }

  return value;
}

// cacheKey（必传，流标识级缓存键）：增量缓存切分键
// progressOverride（= options.progressText / message.progress，
//   快照级进度行）——优先于缓存提取，接通 完成分支删除后失连的
//   '工具调用'块渲染出口（子工具原始 result 不匹配进度正则致缓存提取恒空的场景由该参兜住）
function renderLoadingToolContent(
  value: string,
  thinkingOverride: string | undefined,
  cacheKey: string,
  progressOverride?: string,
) {
  const { thinking: thinkingFromResult } = splitLoadingToolContentCached(cacheKey, value);
  const thinking = thinkingOverride?.trim() || thinkingFromResult;
  const progressContent = progressOverride?.trim()
    || latestToolProgressTextCached(cacheKey, value)
    || (thinking ? '' : '执行中');

  return (
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      {thinking ? (
// 统一折叠策略：思考块用 ThinkingBlock（超长折叠/字数摘要/摘要头/滚动上限），
        //   loading={<span />} 与 title 保持既有视觉语义
        <ThinkingBlock content={thinking} loading={<span />} title="思考内容" defaultExpanded />
      ) : null}
      {progressContent ? (
// 统一折叠策略：进度块用 ThinkingBlock（与思考块/ToolCallCard 兜底路径同源），
        //   超长进度获得滚动上限 + 尾部自动滚动 + 字数摘要，避免流式累积无限撑高消息流
        <ThinkingBlock content={progressContent} loading={<span />} title="工具调用" defaultExpanded />
      ) : null}
    </Space>
  );
}

function resolveTaskDisplayTitle(options: {
  toolName: string;
  rawArguments: string;
  toolSummaries?: ToolSummary[];
}): string {
  const toolDisplayName = resolveToolDisplayName(
    options.toolName,
    options.toolSummaries,
  );
  const taskTitle = pickTaskTitleFromArguments(options.rawArguments);
  return taskTitle || toolDisplayName;
}

export { isDelegatedExecutorToolCall } from '../lib/task-output';

function buildLegacySegments(
  thinking: string,
  toolCalls: ToolCallInfo[],
): AssistantMessageSegment[] {
  const segments: AssistantMessageSegment[] = [];

  if (thinking) {
    segments.push({
      id: 'legacy-reasoning',
      type: 'reasoning',
      text: thinking,
    });
  }

  for (const toolCall of toolCalls) {
    segments.push({
      id: `legacy-tool-${toolCall.callId}`,
      type: 'tool_call',
      toolCallId: toolCall.callId,
    });
  }

  return segments;
}

function renderToolCallSegment(
  toolCall: ToolCallInfo,
  loading: boolean,
  toolSummaries?: ToolSummary[],
) {
  const title = resolveTaskDisplayTitle({
    toolName: toolCall.name,
    rawArguments: toolCall.arguments,
    toolSummaries,
  });

  return (
    <ThoughtChain
      items={[
        {
          key: toolCall.callId,
          title,
          status: loading ? 'loading' : 'success',
        },
      ]}
    />
  );
}

function renderToolResultSegment(
  messageId: string,
  toolCall: ToolCallInfo,
  loading: boolean,
  createdAt: string,
  toolSummaries?: ToolSummary[],
  options?: { includeStructuredFilePreview?: boolean; thinkingText?: string; progressText?: string; content?: string },
) {
  const title = resolveTaskDisplayTitle({
    toolName: toolCall.name,
    rawArguments: toolCall.arguments,
    toolSummaries,
  });
  const delegated = isDelegatedExecutorToolCall(toolCall);
  const titleContent = (
    <Flex align="center" gap={8} wrap>
      <span>{title}</span>
      {(delegated || loading || toolCall.startedAt) && <TaskTime active={loading}
        startedAt={toolCall.startedAt} finishedAt={toolCall.finishedAt} recordedAt={createdAt} />}
    </Flex>
  );
  const thinkingText = options?.thinkingText?.trim() || '';
// 运行中（loading）不把 toolCall.result（=末项子工具结果 JSON）作为渲染输入，
//   使用 options.content（=message.content=快照 payload.result：思考全量/最新进度文本）——
  //   彻底移除「工具调用任务调用结果（Result 内容）」混入运行中 tool 显示区域；
  //   完成态（loading=false）仍仅渲染 Result（既有正确行为，零回归）
  const content = loading
    ? options?.content || ''
    : renderToolResultContent(toolCall.result || '', {
        includeStructuredFilePreview: options?.includeStructuredFilePreview,
      });
  const renderedContent = loading ? (
// 接通 options.progressText（=message.progress，消息级进度文本）
    //   作为'工具调用'块内容——运行中可见且内容可追溯；完成分支不受影响
    //   （loading=false 不进本调用，仅渲染 Result，零回归）；
    //   executor 任务卡已由徽标分支短路（ExecutorTaskCard），本路径仅服务主智能体链路
    renderLoadingToolContent(content, thinkingText, toolCall.callId, options?.progressText)
  ) : (
// 完成分支仅渲染 Result（RichMarkdown）；思考块/工具调用块移除
    <div style={{ maxHeight: TOOL_RESULT_EXPANDED_MAX_HEIGHT_PX, overflowY: 'auto' }}>
      <RichMarkdown content={content} />
    </div>
  );

  return (
    <div className={delegated ? 'chat-delegate-card' : 'chat-tool-plain'} style={{ width: '100%', maxWidth: '100%', minWidth: 0 }}>
      <ThoughtChain
        className="chat-tool-result-chain"
        styles={{
          item: {
            width: '100%',
            minWidth: 0,
          },
          itemContent: {
            maxWidth: '100%',
            minWidth: 0,
          },
        }}
        items={[
          {
            key: messageId,
            title: titleContent,
            content: renderedContent,
            status: toolCall.isError || toolCall.status === 'error' ? 'error' : loading ? 'loading' : 'success',
            collapsible: !loading,
          },
        ]}
      />
    </div>
  );
}

/**
 * 辅助函数：生成附件摘要文本
 * 
 * - 全部为图片：「已发送 N 张图片」
 * - 包含其他类型：「已发送 N 个附件」
 */
function renderUserAttachmentSummary(attachments: ChatAttachment[]): string {
  if (!attachments.length) {
    return '';
  }
  const allImages = attachments.every((attachment) =>
    isImageContentType(attachment.contentType),
  );
  if (allImages) {
    return `已发送 ${attachments.length} 张图片`;
  }
  return `已发送 ${attachments.length} 个附件`;
}

function UserAttachments({ attachments, conversationId }: {
  attachments: (ChatAttachment & { previewUrl?: string })[];
  conversationId?: string | null;
}) {
  const view = useFileViewer();
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const group = useRef<HTMLDivElement>(null);
  const urls = useRef(new Map<string, string>());
  const pending = useRef(new Map<string, Promise<Blob>>());
  useEffect(() => {
    if (!conversationId || !window.electronAPI?.file?.read) return;
    let cancelled = false;
    // 缓存消息和数据库回读可能先后到达。同一附件共用在途读取，图片按顺序加载。
    const loadImages = async () => {
      for (const { storageKey, contentType, previewUrl } of attachments) {
        if (cancelled) return;
        if (previewUrl || !isImageContentType(contentType) || urls.current.has(storageKey)) continue;
        try {
          let request = pending.current.get(storageKey);
          if (!request) {
            request = window.electronAPI.file.read({ conversationId, storageKey })
              .then(result => new Blob([result.data], { type: contentType }))
              .finally(() => pending.current.delete(storageKey));
            pending.current.set(storageKey, request);
          }
          const blob = await request;
          if (cancelled) return;
          const url = URL.createObjectURL(blob);
          urls.current.set(storageKey, url);
          setPreviews(prev => ({ ...prev, [storageKey]: url }));
        } catch (err) {
          console.warn('[ChatMessageContent] preview read failed:', err);
        }
      }
    };
    if (!group.current || !attachments.some(a =>
      !a.previewUrl && isImageContentType(a.contentType) && !urls.current.has(a.storageKey))) return;
    // 原生图片懒加载发生在生成 Blob 之后。接近消息视口时再读附件。
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        void loadImages();
      }
    }, { root: group.current.closest('.timeline-scroll'), rootMargin: '300px 0px' });
    observer.observe(group.current);
    return () => { cancelled = true; observer.disconnect(); };
  }, [conversationId, attachments]);
  useEffect(() => {
    const owned = urls.current;
    return () => {
      for (const url of owned.values()) URL.revokeObjectURL(url);
      owned.clear();
    };
  }, []);
  const imageSize = attachments.filter(a => isImageContentType(a.contentType)).length <= 1 ? 300 : 144;
  return <Flex ref={group} wrap gap={8} justify="flex-end">
    {attachments.map(a => {
      const key = a.id || a.storageKey;
      const src = a.previewUrl || previews[a.storageKey];
      const image = isImageContentType(a.contentType);
      if (image && src) return <PreviewImage key={key} src={src} alt={a.name} size={imageSize} />;
      const chip = <button key={key} className="file-chip" title={a.name}
          onClick={() => view({ target: a.storageKey, name: a.name, size: a.size, uploaded: true })}>
          <FileOutlined /><span>{a.name}</span><small>{formatFileSize(a.size)}</small>
        </button>;
      // 预留缩略图尺寸，避免上方图片加载后把正在阅读的消息推离视口。
      return image ? <span key={key} style={{ width: imageSize, maxWidth: '100%', height: imageSize,
        maxHeight: '54vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{chip}</span> : chip;
    })}
  </Flex>;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 用户文本气泡 */
function UserTextBubble({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const shouldCollapse = text.length > USER_TEXT_COLLAPSE_THRESHOLD;
  const visibleText =
    shouldCollapse && !expanded
      ? `${text.slice(0, USER_TEXT_COLLAPSE_THRESHOLD).trimEnd()}\n...`
      : text;

  return (
    <div
      style={{
        alignSelf: 'flex-end',
        maxWidth: '100%',
        padding: '10px 14px',
        borderRadius: 14,
        background: 'light-dark(#edf3ff, var(--message-bg, #293649))',
        color: 'light-dark(#1c335a, var(--text))',
      }}
    >
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {visibleText}
      </div>
      {shouldCollapse ? (
        <Button
          type="link"
          size="small"
          onClick={() => setExpanded((current) => !current)}
          style={{
            height: 'auto',
            padding: '8px 0 0',
          }}
        >
          {expanded ? '收起' : '更多'}
        </Button>
      ) : null}
    </div>
  );
}

export const ChatMessageContent = memo(function ChatMessageContent({
  message,
  toolSummaries,
  conversationId,
  executorPanel,
}: {
  message: ChatMessage;
  /**
   * 工具摘要列表（用于把 toolCall.name 解析为 displayName）
   * 
    * 调用方传入（config?.tools）
   */
  toolSummaries?: ToolSummary[];
  /**
    * 当前会话 ID（用于附件图片异步 file:read 时的前缀校验）
   * 来自 ChatArea 传入,缺失时降级：仅使用已有 previewUrl/storageKey fallback
   */
  conversationId?: string | null;
  /**
   * executor 任务卡面板上下文（onOpenPanel 打开右栏 + activeDelegateCallId
   * 判定按钮激活态）；不传时任务卡按钮仍可复制路径调用（无面板联动，保持 props 兼容）
   */
  executorPanel?: {
    onOpenPanel: (delegateCallId: string) => void;
    activeDelegateCallId: string | null;
  };
}) {
  if (message.role === 'user') {
    const attachments = message.attachments ?? [];
    const text = message.content || '';
    const attachmentContent = attachments.length ?
      <UserAttachments key={conversationId} attachments={attachments} conversationId={conversationId} /> : null;

// 情况 1：仅附件无文本 → 仅显示附件
    if (!text && attachments.length > 0) {
      return (
        <Flex vertical align="flex-end" gap={8} style={{ width: '100%' }}>
          {attachmentContent}
        </Flex>
      );
    }

// 情况 2：文本 + 附件 → 显示附件 + 文本
    if (text && attachmentContent) {
      return (
        <Flex vertical align="flex-end" gap={8} style={{ width: '100%' }}>
          {attachmentContent}
          <UserTextBubble text={text} />
        </Flex>
      );
    }

    // 情况 3：仅文本
    if (text) {
      return (
        <Flex vertical align="flex-end" gap={8} style={{ width: '100%' }}>
          <UserTextBubble text={text} />
        </Flex>
      );
    }

    // 兜底：空消息
    return (
      <Flex vertical align="flex-end" gap={8} style={{ width: '100%' }}>
        <UserTextBubble text="[空消息]" />
      </Flex>
    );
  }

  // 工具消息
  if (message.role === 'tool') {
    // executor 任务虚拟消息徽标分发（运行中任务卡=最新一行思考+图标按钮，
    //   不显示思考折叠块/工具调用块；既有 renderToolResultSegment/ToolCallCard 兜底路径不动）
    const executorTaskBadge = (message as ExecutorTaskChatMessage).executorTask;
    if (executorTaskBadge && EXECUTOR_RECORD_PANEL_ENABLED) {
      return (
        <ExecutorTaskCard
          badge={executorTaskBadge}
          onOpenPanel={executorPanel?.onOpenPanel ?? (() => undefined)}
          panelActive={
            executorPanel
              ? executorPanel.activeDelegateCallId === executorTaskBadge.delegateCallId
              : false
          }
        />
      );
    }
    const toolInfo = message.toolCall;
    if (!toolInfo) {
      return null;
    }
    // 优先使用 ThoughtChain 渲染（更丰富的展示：执行耗时 + 思考/进度分离）
    // 若结构化字段缺失则退回 ToolCallCard 兜底
    if (isMemoryAction(toolInfo.name)) return <MemoryAction call={toolInfo} />;
    if (isDelegatedExecutorToolCall(toolInfo) && toolInfo.status !== 'loading') {
      return <DelegatedResult call={toolInfo} recordedAt={message.createdAt} aborted={message.status === 'abort'} />;
    }
    if (toolInfo.startedAt || toolInfo.finishedAt) {
      return renderToolResultSegment(
        message.id,
        toolInfo,
        message.status === 'loading',
        message.createdAt,
        toolSummaries,
        { includeStructuredFilePreview: true, thinkingText: message.thinking, progressText: message.progress, content: message.content },
      );
    }
    return <ToolCallCard toolCall={toolInfo} recordedAt={message.createdAt} />;
  }

  // 助理消息
  // ============================================================
  // 空泡过滤：finishReason='tool_calls' + content='\n\n' + reasoning 空时不渲染
  // 
  // 由 lib/message-filter.ts 的 isEmptyAssistantBubble 实现
  // ============================================================
  if (isEmptyAssistantBubble(message)) {
    return null;
  }

  const content = message.content || '';
  const thinking = message.thinking || '';
  const toolCalls = message.toolCalls || [];

  if (
    !content.trim() &&
    !thinking.trim() &&
    toolCalls.length > 0 &&
    toolCalls.every(isDelegatedExecutorToolCall)
  ) {
    return null;
  }

  const segments = message.segments?.length
    ? message.segments
    : buildLegacySegments(thinking, toolCalls);

  // 加载中且无内容时显示 spinner
  if (
    !content &&
    segments.length === 0 &&
    message.status === 'loading'
  ) {
    return <Spin size="small" />;
  }

  return (
    <Space direction="vertical" size="small" style={{ width: '100%' }}>
      {segments.map((segment, index) => {
// 元素级结构防御（先判结构后读字段）——null/非对象元素跳过渲染，
//   保证 render 期永不因 segments 元素结构抛 TypeError（畸形数据经读库净化 /
//   渲染组装净化后理论不可达，此处为最终消费兜底防御，二者并存）
        if (!segment || typeof segment !== 'object') {
          return null;
        }
        if (segment.type === 'reasoning') {
// reasoning 段 text 非 string（缺失/null/数字等旧数据）归一 '' 再 trim
          const text =
            typeof segment.text === 'string' ? segment.text.trim() : '';

          if (!text) {
            return null;
          }

          const isActive =
            message.status === 'loading' && index === segments.length - 1;

          return (
// 统一折叠策略：reasoning 段用 ThinkingBlock（与 renderLoadingToolContent 思考块同源），
            //   超长内容非 loading 默认收起 + 字数摘要 + 摘要头 + 展开态滚动上限
            <ThinkingBlock
              key={`${segment.id}-${isActive ? 'active' : 'done'}`}
              content={text}
              loading={isActive}
              defaultExpanded={isActive}
              title={isActive ? '思考中' : '思考过程'}
            />
          );
        }

        const toolCall = toolCalls.find(
          (item) => item.callId === segment.toolCallId,
        );

        if (!toolCall) {
          return null;
        }

        if (toolCall.name === 'ask_user' || isDelegatedExecutorToolCall(toolCall)) {
          return null;
        }

        if (message.status !== 'loading') {
          return null;
        }

        const isLoading = index === segments.length - 1;

        return (
          <div key={segment.id} className="chat-tool-plain">
            {renderToolCallSegment(toolCall, isLoading, toolSummaries)}
          </div>
        );
      })}

      {content ? (
        <RichMarkdown content={content} />
      ) : null}
    </Space>
  );
});
