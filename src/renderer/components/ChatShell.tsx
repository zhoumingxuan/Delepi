/**
 * ChatShell 主聊天容器（编排层）
 * 组合 ChatHeader + ChatArea + SenderBox + Sidebar + ConfigDrawer
 *
 * 数据与状态：
 * - 数据获取：window.electronAPI.* IPC 调用
 * - 事件流：useChat hook 内置 IPC 事件订阅
 * - 状态管理：useChat 统一管理消息与会话状态
 * - 文件上传：useFileUpload 本地预览
 * - 用户认证：Delepi 单窗口无需登录态路由
 *
 * 样式对齐：
 * - 侧边栏 280px 固定宽度（borderRight: 1px solid）
 * - 内容区 flex:1, minWidth:0, minHeight:0, overflow:hidden
 * - 三色头像：AI #2563eb（蓝）/ User #16a34a（绿）/ Tool 无头像
 *
 * 业务逻辑保留（不准动）：
 * - useChat 内部 sendMessage / abortChat 五重守卫
 * - useChat 内部 11 个 IPC 事件订阅
 * - useSettings / useFileUpload hooks 接口签名
 */

import { Activity, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useProjectRoot } from '../hooks/useProjectRoot';
import { App as AntApp } from 'antd';
import { CloudServerOutlined, DisconnectOutlined, LoadingOutlined, ReloadOutlined } from '@ant-design/icons';
import { WorkspaceStatus } from './DockLayout';
import { ChatArea, mergeVirtualMessagesIntoTimeline } from './ChatArea';
import { pendingQuestionId, QuestionDrafts } from './ChatQuestion';
import { groupDelegateBatches } from '../lib/delegate-timeline';
import { ChatHeader, QuickOpen, type Panel } from './ChatHeader';
import { useProjectSearchKeys } from '../hooks/useProjectSearchKeys';
import { useRevealWorkspace, useViewerBindings } from './FileViewer';
import { WorkspaceInspector } from './WorkspaceInspector';
import { AssistantPanel } from './SmartEdit';
import { createAssistantSession } from '../lib/smart-edit-origin';
import { PaneDivider } from './PaneDivider';
import { TerminalWorkspace, useTerminals } from './TerminalWorkspace';
import { UploadWorkspace } from './UploadWorkspace';
import { projectUploads } from '../lib/project-uploads';
import { useProjects } from '../hooks/useProjects';
import '../styles/workspace.css';
import { ConfigDrawer } from './ConfigDrawer';
import { Sidebar, type SettingsTab } from './Sidebar';
import { SenderBox, type DraftActions } from './SenderBox';
import { useExecutionTarget } from '../hooks/useExecutionTarget';
import { IPC_CHAT } from '@shared/ipc-channels';
import { isAbsoluteDirectory, sshStatus, type ExecutionTarget, type ProjectSsh, type ProjectSshEvent } from '@shared/project-ssh';
import { useChat } from '../hooks/useChat';
import {
  useExecutorTaskRecords,
  EXECUTOR_RECORD_PANEL_ENABLED,
} from '../hooks/useExecutorTaskRecords';
import { ExecutorRecordDrawer } from './ExecutorRecordDrawer';
import { useFileUpload } from '../hooks/useFileUpload';
import { useSettings } from '../hooks/useSettings';

import type { ConfigMissingItem, ConversationModelReadiness, ModelProfile } from '@shared/types/config';
import type { ConversationCleanupOptions } from '@shared/types/conversation-cleanup';
import { ConfigCheckModal } from './ConfigCheckModal';
import { CleanupConversationsModal } from './CleanupConversationsModal';
import { NewConversationProfileModal } from './NewConversationProfileModal';
import { useConfigReadiness } from '../hooks/useConfigReadiness';

/**
 * 值守指令跳转载荷（preload watch.onCommandNavigate 原样透传）。
 * 全局 electron.d.ts 未声明 watch 分组，
 * 沿用 ConfigDrawer/OtherSettingsTab 的局部类型 + 断言访问方式。
 */
interface WatchCommandNavigationPayloadLite {
  conversationId: string;
  conversationTitle: string;
  commandType: 'send_message' | 'new_conversation';
  requestId: string;
  subject: string;
  receivedAtIso: string;
  createdNewConversation: boolean;
}

/** watch 跳转订阅 API 的局部类型 */
type WatchNavigateApi = {
  onCommandNavigate?: (listener: (payload: unknown) => void) => () => void;
};

/**
 * 会话模型配置就绪检查 API 的局部类型
 * （preload config.getConversationReadiness；全局 electron.d.ts 未声明，经局部类型断言访问）
 */
type ConversationReadinessApi = {
  getConversationReadiness?: (params?: { conversationId?: string }) => Promise<ConversationModelReadiness>;
};

/**
 * 新建对话方案决策结果（无会话直发 与 新建会话按钮 共用同一套决策）：
 * - default：按主进程「最近选择的配置方案 ID」创建（该变量有值且所指方案仍存在）；
 * - profile：用户本次在方案选择弹框中显式选择的方案。
 */
type NewConversationProfileChoice =
  | { kind: 'default' }
  | { kind: 'profile'; profileId: string };

type QueuedSend = { text: string; executionTarget: ExecutionTarget; conversationId: string };

export function ChatShell() {
  const { message: messageApi } = AntApp.useApp();
  const workspace = useProjects();

  const {
    messages,
    historyReady,
    filter,
    selectHistory,
    messageLoading,
    conversationId,
    conversations,
    sendMessage,
    abortChat,
    expireQuestion,
    createConversation: createChat,
    renameConversation,
    prepareNewConversation,
    deleteConversation,
    cleanupConversations,
    switchConversation,
/** 守卫 + 状态相关 */
    isConversationSending,
    isConversationRunning,
/** 当前会话 error 状态（sendMessage catch 活跃会话命中时写入），错误条消费 */
    error,
    clearError,
    /** 滚动状态相关 */
    showScrollToBottom,
    setShowScrollToBottom,
    stickToBottomRef,
    scrollSettleTick,
    /** ：取消待收口标记查询 / 可重发通知订阅 */
    isConversationCancelPendingSettle,
    onCancelPendingSettleReissue,
  } = useChat({ projectsReady: !workspace.loading && !workspace.unavailable, messageApi: { error: (content: string) => messageApi.error(content) } });

  const { forget, byId } = workspace;
  const browsing = byId.get(filter);
  const activeConversation = useMemo(
    () => conversations.find(c => c.id === conversationId),
    [conversations, conversationId],
  );
  const lastViewed = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    if (activeConversation) lastViewed.current.set(activeConversation.projectId ?? 'none', activeConversation.id);
  }, [activeConversation]);
  const browsingRemote = browsing?.isLocal === false;
  const browsingSsh = browsingRemote ? browsing.ssh : undefined;
  useEffect(() => { window.electronAPI?.viewing?.(conversationId); }, [conversationId]);
  const historyRef = useRef(conversations);
  historyRef.current = conversations;
  const reveal = useCallback(async (id: unknown) => {
    if (typeof id !== 'string') return;
    const history = await selectHistory('');
    if (!history) return;
    setDirectory(null);
    if (!history.some(c => c.id === id)) {
      messageApi.info('此对话已删除或暂时无法打开');
      return;
    }
    switchConversation(id);
  }, [messageApi, selectHistory, switchConversation]);
  useEffect(() => {
    const offReveal = window.electronAPI.on(IPC_CHAT.REVEAL, reveal);
    const offFinished = window.electronAPI.on(IPC_CHAT.FINISHED, id => {
      const title = historyRef.current.find(c => c.id === id)?.title;
      const close = messageApi.success(
        <span className="task-finished">
          {title && <span className="task-finished-title" title={title}>{title}</span>}
          <span>任务已完成</span>
          <button type="button" className="task-reveal" onClick={() => { close(); reveal(id); }}>查看结果</button>
        </span>, 6);
    });
    return () => { offReveal(); offFinished(); };
  }, [messageApi, reveal]);
  const project = conversationId ? byId.get(activeConversation?.projectId ?? '') : browsing;
  const execution = useExecutionTarget(conversationId, project);
  const { select, draftKey, local, remote, saved, stale } = execution;
  // 恢复会话时先确定项目，避免把远端任务误派到本机。
  const target = workspace.loading || workspace.unavailable ||
    (conversationId && (!activeConversation || (activeConversation.projectId && !project))) ? undefined : execution.target;
  const terminals = useTerminals(target?.kind === 'ssh' ? target.ssh : undefined);
  const openTerminal = terminals.open;
  const [directoryMode, setDirectory] = useState<'auto' | 'local' | 'ssh' | null>(null);
  const directory = directoryMode === 'auto'
    ? (browsingRemote && (!isAbsoluteDirectory(browsing.path) || target?.kind !== 'local') ? 'ssh' : 'local')
    : directoryMode;
  const access = useProjectRoot(directory === 'ssh' ? browsingSsh : directory === 'local' ? browsing?.path : undefined,
    browsingSsh ? browsing : undefined);
  const viewingTarget = project && project.id === filter && directory === target?.kind;
  const draftsRef = useRef(new Map<string, string>());
  const carryDraftTo = useRef<string | null>(null);
  const currentDraft = useRef(draftKey);
  currentDraft.current = draftKey;
  const createConversation = useCallback(async (profileId?: string, fromDraft = true) => {
    if (currentDraft.current !== draftKey) return null;
    if (browsingRemote && !browsingSsh) {
      messageApi.warning('请先设置项目的远端连接');
      return null;
    }
    return createChat(profileId, async (id, stillHere) => {
      const activate = stillHere() && currentDraft.current === draftKey;
      // 从已有对话新建时按选中的项目确定环境，直发和添加附件保留草稿中的手动选择。
      if (browsing && browsingSsh) {
        const next = fromDraft && !conversationId && target ? target : { kind: 'ssh' as const, projectId: browsing.id, ssh: browsingSsh };
        select(next, id);
      }
      if (!conversationId) {
        if (activate) carryDraftTo.current = id;
        else {
          const text = draftsRef.current.get(draftKey);
          if (text) draftsRef.current.set(id, text);
          draftsRef.current.delete(draftKey);
        }
      }
      return activate;
    }, filter);
  }, [createChat, filter, conversationId, browsing, browsingRemote, browsingSsh, messageApi, target, select, draftKey]);

  // 当前会话错误统一提示一次。
  const shownErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!error || !conversationId) {
      shownErrorRef.current = null;
      return;
    }
    if (shownErrorRef.current === error) {
      return;
    }
    shownErrorRef.current = error;
    messageApi.error(error);
    clearError();
  }, [clearError, conversationId, error, messageApi]);

  // executor 任务记录显示侧数据 hook（订阅 executor:record-signal + 增量拉取；
  //   挂载点与任务卡徽标分支统一受 EXECUTOR_RECORD_PANEL_ENABLED 纯显示开关控制）
  const taskDrafts = useRef(new Map<string, Map<string, string>>());
  function draftsForTasks(id: string) {
    let drafts = taskDrafts.current.get(id);
    if (!drafts) {
      drafts = new Map();
      taskDrafts.current.set(id, drafts);
    }
    return drafts;
  }
  const executorRecords = useExecutorTaskRecords({ conversationId });
  const { forgetTasks } = executorRecords;

  const { config, loading: configLoading, saveConfig, saveAllConfig, reloadConfig } =
    useSettings();
  const saveConversationConfig = useCallback<typeof saveConfig>(
    (key, value, id, profileId, mode) => saveConfig(key, value, id ?? conversationId, profileId, mode),
    [saveConfig, conversationId],
  );
  // ============================================================
// 无会话粘贴前置建会话 + 批次级用户反馈注入（粘贴即落盘）
  // ============================================================
  const ensureConversationForUpload = useCallback(async () => {
    const conv = await createConversation();
    if (!conv && currentDraft.current !== draftKey) messageApi.warning('会话已切换，附件未添加');
    return conv?.id ?? null;
  }, [createConversation, draftKey, messageApi]);
  // 粘贴批次级用户反馈（预筛跳过 / 会话创建失败 / 批次聚合失败 toast，接 messageApi）
  const notifyUpload = useCallback(
    (level: 'warning' | 'error', text: string) => {
      if (level === 'error') messageApi.error(text);
      else messageApi.warning(text);
    },
    [messageApi],
  );
  const {
    pendingFiles,
    addPendingFiles,
    removePendingFile,
    clearLocalOnly,
    savingCount: fileSavingCount,
    setConversationId: setUploadConversationId,
  } = useFileUpload({ ensureConversation: ensureConversationForUpload, notify: notifyUpload });

  const sendInFlightConversationIdsRef = useRef<Set<string>>(new Set()); // 防重入（按会话隔离）：记录在途发送的会话 id，拦截同会话重复触发
  // （取消后窗口内发送排队重发）：取消窗口内暂存的待发文本（按会话 ID 键控）。
  //   flightKey 命中且该会话存在"取消待收口"标记时暂存原文本；flightKey 释放（前序
  //   chat:send promise settle）后自动以原内容重走完整 handleSend 流程（仍过全部现有
  //   发送守卫）。附件不入暂存：重发时按 pendingFiles 现状走既有上传/附件流程，与正常
  //   发送同源。取走即删保证至多重发一次。
  const queuedResendsRef = useRef<Map<string, QueuedSend>>(new Map());
  // ：handleSend 最新引用（排队重发经此调用，规避 useCallback 自引用依赖；
  //   渲染期同步赋值，模式对齐 messageApiRef/conversationsRef）
  const handleSendRef = useRef<((senderTextOrQueued?: string | QueuedSend) => Promise<void>) | null>(null);

  const [inputValue, setInputValue] = useState('');
  const draftActions = useRef<DraftActions>(null);
  const previousDraft = useRef({ draftKey, conversationId });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [configDrawerActiveTab, setConfigDrawerActiveTab] = useState<SettingsTab>('model');
const [showConfigCheckModal, setShowConfigCheckModal] = useState(false);
const [configCheckMissingItems, setConfigCheckMissingItems] = useState<ConfigMissingItem[]>([]);
const [cleanupOpen, setCleanupOpen] = useState(false);
  // 新建对话方案选择弹框：主进程判定「无可用默认方案（变量为空或所指方案已不存在）」时打开；
  //   发起方 = 无会话直发 与 新建会话按钮（同一套决策）
  const [newChatProfileModalOpen, setNewChatProfileModalOpen] = useState(false);
  const [newChatProfiles, setNewChatProfiles] = useState<ModelProfile[]>([]);
  // 方案选择弹框 → 发起决策一侧的桥：确认/取消时以所选方案 ID 或 null 收口（同一时刻至多一个等待方）
  const profileChoiceResolverRef = useRef<((profileId: string | null) => void) | null>(null);


const { check } = useConfigReadiness();

  // ============================================================
  // 会话模型配置就绪视图（config:conversation-readiness）
  // 唯一来源 = 主进程按 conversations.model_profile_id 解析（与 chat:send 运行期取值同一函数）；
  // 会话切换 / 全局配置变化后重新拉取，供发送前置守卫与配置抽屉关闭守卫使用。
  // ============================================================
  const [conversationReadiness, setConversationReadiness] = useState<ConversationModelReadiness | null>(null);
  const conversationReadinessApi = useMemo(
    () => (window.electronAPI?.config as unknown as ConversationReadinessApi | undefined),
    [],
  );
  const fetchConversationReadiness = useCallback(
    async (targetConversationId: string | null): Promise<ConversationModelReadiness | null> => {
      if (!conversationReadinessApi?.getConversationReadiness) {
        return null;
      }
      try {
        return await conversationReadinessApi.getConversationReadiness(
          targetConversationId ? { conversationId: targetConversationId } : undefined,
        );
      } catch {
        // 取回失败 → null（未知态）：发送侧按「三项全缺」显式失败，不静默放行
        return null;
      }
    },
    [conversationReadinessApi],
  );
  const [bindingVersion, setBindingVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void fetchConversationReadiness(conversationId).then(readiness => {
      if (!cancelled) setConversationReadiness(readiness);
    });
    return () => { cancelled = true; };
  }, [conversationId, config, bindingVersion, fetchConversationReadiness]);
  useLayoutEffect(() => setConversationReadiness(null), [conversationId]);
  const handleProfileBindingChanged = useCallback(() => setBindingVersion(v => v + 1), []);

  const conversationModelReady =
    conversationId === null || conversationReadiness === null
      ? true
      : conversationReadiness.profileResolved && conversationReadiness.missing.length === 0;

  const messageListRef = useRef<HTMLDivElement | null>(null);

  // 空项目也有独立的输入位置。切换前保存草稿，首次创建时随新会话迁移。
  useLayoutEffect(() => {
    const previous = previousDraft.current;
    if (previous.draftKey === draftKey) return;
    previousDraft.current = { draftKey, conversationId };
    const carryId = carryDraftTo.current;
    carryDraftTo.current = null;
    if (!previous.conversationId && carryId && conversationId === carryId) {
      draftsRef.current.delete(previous.draftKey);
      return;
    }
    const exists = !!filter || !previous.conversationId || conversations.some(c => c.id === previous.conversationId);
    if (exists && inputValue.trim()) draftsRef.current.set(previous.draftKey, inputValue);
    else draftsRef.current.delete(previous.draftKey);
    setInputValue(draftsRef.current.get(draftKey) ?? '');
  }, [draftKey, conversationId, inputValue, conversations, filter]);

  // ============================================================
// useFileUpload 需要知道当前会话 ID 才能调用 file:upload
  // conversationId 变化（包括新建会话、切换会话）时同步给 useFileUpload；
  // 切会话清理由 hook 内 setConversationId 规则承担（A→B/A→null 清空本地列表，
  // 磁盘文件保留；已随消息发送的文件不再拉回输入框）
  // ============================================================
  useLayoutEffect(() => {
    setUploadConversationId(conversationId);
  }, [conversationId, setUploadConversationId]);

  // ============================================================
  // 值守指令解析成功 → 自动切到目标对话 + 用户可见提示
  // - 主进程只在「解析成功且目标会话确定」时推送（role 过滤 / 主题过滤 /
  //   发件人拒绝 / 非指令 四类在解析前即返回，永不推送）
  // 值守目标可能位于其他项目，和任务完成通知共用跨项目定位。
  // ============================================================
  useEffect(() => {
    const watchApi = (window as unknown as { electronAPI?: { watch?: WatchNavigateApi } })
      .electronAPI?.watch;
    if (!watchApi?.onCommandNavigate) {
      return;
    }
    const unsubscribe = watchApi.onCommandNavigate((raw) => {
      const payload = raw as WatchCommandNavigationPayloadLite | null;
      if (!payload?.conversationId) {
        return;
      }
      void reveal(payload.conversationId);
      const title = payload.conversationTitle || '新对话';
      messageApi.success(
        payload.createdNewConversation
          ? `值守指令已新建对话「${title}」并开始执行（${payload.requestId}）`
          : `值守指令已接收：已切换到对话「${title}」（${payload.requestId}）`,
        6,
      );
    });
    return unsubscribe;
  }, [messageApi, reveal]);

  // ============================================================
// 落盘窗口中的文件数取自 useFileUpload.savingCount
// 避免出现「useChat 的上传计数始终为 0 + useFileUpload 直通落盘中」的不一致
  // ============================================================
  const uploading = fileSavingCount > 0;

  // ============================================================
  // 滚动状态
  // - stickToBottomRef：粘底滚动开关（useChat 拥有 + 切换会话时重置）
  // - showScrollToBottom：向下滚动按钮可见性
  // ============================================================

  // ============================================================
  // 守卫判定（沿用 useChat 内部实现，组件层仅做 UI 反馈）
  // ============================================================
  const activeConversationRunning = isConversationRunning(conversationId);
  const activeConversationSending = isConversationSending(conversationId);
// uploading 经 useEffect 块从 useFileUpload.fileSavingCount 计算
  const showCancel = activeConversationSending || activeConversationRunning;
  const questionRef = useRef<(() => void) | null>(null);
  const activeQuestionId = useMemo(() => {
    if (!showCancel) return;
    for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) {
      const id = pendingQuestionId(messages[i]);
      if (id) return id;
    }
  }, [messages, showCancel]);
  // ============================================================
  //  配置完成性校验
  // 检查 mainModelApiKey 和 mainModelName 是否已填写
  // 
  // ============================================================
  const configConfigured = useMemo(() => {
    if (configLoading) return true; // 加载中不拦截
    return (
      (config.mainModelApiKey?.trim() ?? '').length > 0 &&
      (config.mainModelName?.trim() ?? '').length > 0
    );
  }, [config.mainModelApiKey, config.mainModelName, configLoading]);

  // ============================================================
// 6 个低频内联回调 useCallback 化（引用稳定，
  //   流式期间 ChatHeader/Sidebar/SenderBox/ConfigDrawer/ConfigCheckModal
//   的 memo 不被内联新引用击穿；依赖见各行）
  // ============================================================
  const handleCloseConfigDrawer = useCallback(() => setSettingsOpen(false), []);
  const handleConfigDrawerTabChange = useCallback(
    (tab: string) => setConfigDrawerActiveTab(tab as SettingsTab),
    [],
  );
  const handleCloseConfigCheckModal = useCallback(() => setShowConfigCheckModal(false), []);
  const handleGoToConfig = useCallback((tab: string) => {
    setConfigDrawerActiveTab(tab as SettingsTab);
    setSettingsOpen(true);
  }, []);

  // ============================================================
  // 新建对话方案决策（唯一决策点）：无会话直发 与 新建会话按钮 共用
  //   默认方案解析（主进程 conv:create-precheck） → 需要时弹框选择 → 一个方案都没有时打开右侧配置面板
  // ============================================================
  /** 打开方案选择弹框并等待用户选择：选中 → 方案 ID；取消 → null（不预选、不选首个方案） */
  const requestProfileSelection = useCallback((profiles: ModelProfile[]): Promise<string | null> => {
    const previousResolver = profileChoiceResolverRef.current;
    setNewChatProfiles(profiles);
    setNewChatProfileModalOpen(true);
    return new Promise<string | null>((resolve) => {
      profileChoiceResolverRef.current = resolve;
      if (previousResolver) {
        // 同一时刻只允许一个选择请求在等：先前等待方按「取消」收口，避免其调用方永久悬挂
        previousResolver(null);
      }
    });
  }, []);

  /**
   * 返回 null = 本次不创建会话（用户取消 / 一个方案都没有 / 决策取回失败），调用方必须显式中止；
   * 不做任何兜底：不回落全局激活方案、不选首个方案、不自动创建默认方案。
   */
  const resolveNewConversationProfileChoice = useCallback(async (): Promise<NewConversationProfileChoice | null> => {
    const precheck = await prepareNewConversation();
    if (currentDraft.current !== draftKey) return null;
    if (!precheck) {
      // 前置检查取回失败（IPC 异常）：prepareNewConversation 内已提示，此处显式失败中止
      return null;
    }
    if (precheck.profiles.length === 0) {
      // 态三：一个模型配置方案都没有 → 打开右侧配置抽屉并切到模型配置页，不创建会话、不发送
      messageApi.warning('请先新建模型配置方案');
      setConfigDrawerActiveTab('model');
      setSettingsOpen(true);
      return null;
    }
    if (!precheck.needsProfileSelection) {
      // 态一：主进程两级判定已解析到默认方案（仅一个方案 / 面板已选中方案）→ 直接创建，不弹框
      return { kind: 'default' };
    }
    // 态二：无可用默认方案（两级判定均未命中）且方案列表非空 → 弹框让用户选择；取消则中止
    const selectedProfileId = await requestProfileSelection(precheck.profiles);
    if (selectedProfileId === null) {
      return null;
    }
    return { kind: 'profile', profileId: selectedProfileId };
  }, [messageApi, prepareNewConversation, requestProfileSelection, draftKey]);

  // 模型配置就绪不参与按钮禁用判定：发送前置守卫在 handleSend 内以「会话绑定方案」权威判定，
  // 未就绪时弹窗显式失败（不按全局运行时键置灰，避免会话绑定方案非全局激活时误判为不可发送）。
  const draftAtSend = useRef({ conversationId, inputValue, pendingFiles, target });
  draftAtSend.current = { conversationId, inputValue, pendingFiles, target };
  const canSend = !!target &&
    !showCancel &&
    !uploading &&
    (inputValue.trim().length > 0 ||
      pendingFiles.length > 0);

  // ============================================================
  // 交互事件（不准动 Delepi 原有 sendMessage / abortChat 逻辑）
  // - handleSend：转发到 useChat.sendMessage
  // - handleAbort：转发到 useChat.abortChat
  // ============================================================
  // ============================================================
// 仅发送已落盘就绪的文件（uploadStatus === 'ready'）
  // - 落盘窗口内的文件（saving）由场景c 拦截发送；error 项不随消息发送（场景d 提示）
  // - sendMessage 第二参数为 SendAttachment[]（来自 file:upload 已落盘元数据，粘贴时已产生）
  // ============================================================
  const handleSend = useCallback(async (senderTextOrQueued?: string | QueuedSend) => {
    // ：queued 非空=取消窗口内排队重发（text/conversationId 均为暂存时的原快照）；
    //   SenderBox 常规调用只传 string（该实参本就不参与发送内容组装），沿用 inputValue，
    //   全部行为不变
    const queued = typeof senderTextOrQueued === 'object' ? senderTextOrQueued : undefined;
    // ── （一个对话一个 is_running 标志位）：在任何 await 之前捕获目标会话 ID。
    //    本函数内一切守卫/停止/上传/发送一律以该捕获值为唯一身份依据，消除
    //    conversationIdRef.current 在 await 期间被切会话改写导致的身份漂移：
    //    B 的消息只发往 B、停止动作只作用于用户按下那一刻所在的目标会话 ──
    const targetConversationId = queued ? queued.conversationId : conversationId;
    // ：发送文本统一取 sendText（正常= inputValue；queued 重发=原文本快照）
    const sendText = queued ? queued.text : inputValue;

    // ：queued 重发是程序触发的发送动作，不是"点发送=停止"的用户手势；
    //   且重发仅在前序 chat:send promise settle（目标会话运行态已复位）后发生
    if (!queued && showCancel) {
      // ：停止动作绑定捕获的目标会话 ID——即便此间会话被切换，
      //   也只中止用户按下发送/停止那一刻的目标会话，不误伤其他运行中会话
      abortChat(targetConversationId);
      return;
    }
    // ── 场景c：文件上传中 → 明确提示（原为 canSend=false 静默 return）──
    if (fileSavingCount > 0 || pendingFiles.some((f) => f.uploadStatus === 'saving')) {
      messageApi.warning('文件上传中，请稍候再发送');
      return;
    }
    // ：queued 重发不做 canSend 渲染闭包判定——canSend 基于当前会话/当前
    //   输入框计算，与重发目标（暂存快照）无关；其内容非空性由暂存前提保证（暂存仅发生
    //   在 canSend=true 的发送尝试上），showCancel/上传中已在上方对 queued 逐项生效，
    //   方案决策与就绪守卫在下方（与正常发送同一顺序）逐项生效，重发仍通过全部现有发送守卫
    const executionTarget: ExecutionTarget | undefined = queued ? queued.executionTarget : target;
    if (!executionTarget || (!queued && !canSend)) return;
    // 创建前按草稿位置防重入，已有对话按发送时的会话 ID 隔离。
    const flightConversationId = targetConversationId;
    const flightKey = flightConversationId ?? draftKey;
    if (sendInFlightConversationIdsRef.current.has(flightKey)) {
      // ：命中防重入时按"取消待收口"标记区分——
      //   a) 标记存在（用户已取消、前序 chat:send promise 尚未 settle，flightKey 未释放
      //      窗口）：暂存本次待发原文本，flightKey 释放后自动重发（不静默丢弃）；
      //   b) 无标记（普通连击）：保持原静默防重入行为完全不变。
      //   无会话 id（null→创建会话流程）不参与排队（标记仅按具体会话 ID 键控）。
      if (
        flightConversationId !== null &&
        isConversationCancelPendingSettle(flightConversationId)
      ) {
        queuedResendsRef.current.set(flightConversationId, { text: sendText, executionTarget, conversationId: flightConversationId });
      }
      return;
    }
    sendInFlightConversationIdsRef.current.add(flightKey);
    try {
      const root = executionTarget.kind === 'ssh' ? executionTarget.ssh : executionTarget.projectDirectory;
      if (root) {
        const problem = await access.check(root);
        const current = draftAtSend.current;
        if (!queued && (currentDraft.current !== draftKey || current.conversationId !== targetConversationId || current.inputValue !== sendText ||
            current.pendingFiles !== pendingFiles || current.target !== executionTarget)) return;
        if (problem) {
          if (!viewingTarget || !access.visible()) messageApi.error(problem);
          return;
        }
      }
      // ── 无会话直发：与「新建会话」按钮共用同一套新建对话方案决策（默认解析 → 需要时弹框 → 无方案开右侧面板）──
      //    choice=null（用户取消 / 无任何方案 / 决策取回失败）→ 显式中止发送：不创建会话、不发送，输入与附件均未清空
      let resolvedConversationId = targetConversationId;
      let createdConversationForSend = false;
      if (resolvedConversationId === null) {
        const choice = await resolveNewConversationProfileChoice();
        if (!choice) {
          return;
        }
        const createdConversation = choice.kind === 'profile'
          ? await createConversation(choice.profileId)
          : await createConversation();
        if (!createdConversation) {
          // 创建在途去重命中或创建失败（失败已在 createConversation 内提示）：本次不发送，输入与附件保留
          return;
        }
        resolvedConversationId = createdConversation.id;
        createdConversationForSend = true;
      }
      // ── 模型配置就绪守卫：解析源 = 目标会话（已有会话 / 本次新建会话）绑定的模型配置方案 ──
      //    每次发送现取（不吃 conversationReadiness 缓存）；无方案 / 方案不完整 / 解析取回失败 → 弹窗显式失败，
      //    不回落全局激活方案、不选首个方案。
      const active = () => currentDraft.current === resolvedConversationId ||
        (createdConversationForSend && currentDraft.current === draftKey);
      const sendReadiness = await fetchConversationReadiness(resolvedConversationId);
      const readinessResult = check(sendReadiness);
      if (!readinessResult.isReady) {
        if (!active()) return;
        setConfigCheckMissingItems(readinessResult.missingItems);
        setShowConfigCheckModal(true);
        return;
      }
      const files = targetConversationId === conversationId ? pendingFiles : [];
      const readyItems = files.filter((i) => i.uploadStatus === 'ready' && i.uploadedFile);
      const errorItems = files.filter((i) => i.uploadStatus === 'error');
// ── 场景d：上传失败文件 → 明确提示，不随消息发送 ──
      if (errorItems.length > 0) {
        messageApi.warning(`${errorItems.length} 个文件上传失败，将不随消息发送`);
      }
      const attachments = readyItems.map((item) => ({
        id: item.uploadedFile!.id,
        name: item.uploadedFile!.name,
        size: item.uploadedFile!.size,
        contentType: item.uploadedFile!.contentType,
        storageKey: item.uploadedFile!.storageKey,
      }));
      // 发送即清空输入框附件（clearLocalOnly 仅清本地 state，不触发 file:delete，保留磁盘文件）
      if (active()) {
        clearLocalOnly();
        setInputValue('');
      } else if (draftsRef.current.get(resolvedConversationId) === sendText) {
        draftsRef.current.delete(resolvedConversationId);
      }
      if (createdConversationForSend) draftsRef.current.delete(draftKey);
// 第三参显式传入已解析的目标会话 ID（已有会话=进入时捕获值；无会话直发=本次方案决策新建的会话 id）——
      //   sendMessage 内部五重守卫与 IPC 投递均按该 ID 判定/路由，不再依赖 await 后的 conversationIdRef.current
// 发送文本统一取 sendText（queued 重发=原文本快照，正常= inputValue 不变）
      const sent = await sendMessage(sendText, attachments, resolvedConversationId, executionTarget);
      if (!sent && !queued) {
// 受理失败（守卫拦截 / 创建在途去重 / 投递失败）：恢复草稿，杜绝文本静默丢失
        //   （替代原 creatingConversation 在途拦截对输入文本的隐式保护副作用）
        if (active()) setInputValue(sendText);
        else draftsRef.current.set(resolvedConversationId, sendText);
      }
    } finally {
      sendInFlightConversationIdsRef.current.delete(flightKey); // 释放进入时捕获的键：禁用 finally 时刻的 conversationId 状态变量（会话切换后已变值会误删他话）
      // ：flightKey 已释放（=前序 chat:send promise settle 之后；渲染层 abort
      //   归一化（chat:aborted 处理器）与 conversation:updated 合并由主进程在 chat:abort
      //   内先于 settle 推送、渲染层按序先行完成），此时若该会话存在取消窗口暂存的待发
      //   内容，取走即删并自动以原内容重走完整 handleSend 流程（重发仍须通过全部现有
      //   发送守卫；取走即删保证至多重发一次）
      if (flightConversationId !== null) {
        const queuedResendText = queuedResendsRef.current.get(flightConversationId);
        if (queuedResendText !== undefined) {
          queuedResendsRef.current.delete(flightConversationId);
          void handleSendRef.current?.(queuedResendText);
        }
      }
    }
  }, [
    showCancel,
    target,
    access,
    viewingTarget,
    draftKey,
    canSend,
    abortChat,
    sendMessage,
    createConversation,
    resolveNewConversationProfileChoice,
    inputValue,
    pendingFiles,
    clearLocalOnly,
    check,
    fetchConversationReadiness,
    conversationId,
    isConversationCancelPendingSettle,
    fileSavingCount,
    messageApi,
  ]);

  const handleAbort = useCallback(() => {
    // ：停止按钮只中止当前活跃会话——显式传入渲染闭包的 conversationId，
    //   与按钮渲染态（showCancel 按当前会话计算）保持同一身份
    abortChat(conversationId);
  }, [abortChat, conversationId]);

  // ：渲染期同步 handleSend 最新引用（排队重发经此调用，规避 useCallback
  //   自引用依赖；模式对齐 messageApiRef/conversationsRef）
  handleSendRef.current = handleSend;

  // ：订阅取消待收口"可重发"通知。正常时序下重发已由 handleSend 的 finally
  //   主触发完成（暂存取走即删，此处空转）；若异常时序下通知到达时该会话 flightKey 已
  //   释放且暂存仍在，则在此兜底触发（幂等，保证至多重发一次）
  useEffect(() => {
    return onCancelPendingSettleReissue((reissueConversationId: string) => {
      if (sendInFlightConversationIdsRef.current.has(reissueConversationId)) return;
      const queuedText = queuedResendsRef.current.get(reissueConversationId);
      if (queuedText === undefined) return;
      queuedResendsRef.current.delete(reissueConversationId);
      void handleSendRef.current?.(queuedText);
    });
  }, [onCancelPendingSettleReissue]);

  // 新建对话入口：与无会话直发共用同一套方案决策（默认解析 → 需要时弹框 → 无任何方案打开右侧配置面板）
  const newChatPrecheckInFlightRef = useRef(false);
  const handleNewChat = useCallback(async () => {
    if (newChatPrecheckInFlightRef.current) {
      return; // 决策在途去重（防连击重复弹框/重复创建）
    }
    newChatPrecheckInFlightRef.current = true;
    try {
      const choice = await resolveNewConversationProfileChoice();
      if (!choice) {
        return;
      }
      const created = await createConversation(choice.kind === 'profile' ? choice.profileId : undefined, false);
      if (created) {
        setDirectory(null);
        requestAnimationFrame(() => draftActions.current?.focus());
      }
    } finally {
      newChatPrecheckInFlightRef.current = false;
    }
  }, [createConversation, resolveNewConversationProfileChoice]);

  // 弹框确认：把所选方案交给发起决策的一侧（无会话直发 / 新建会话），由其按既有通道创建对话
  //   （主进程校验方案存在 → 创建绑定该方案的对话 → 写入「最近选择的配置方案 ID」）
  const handleNewChatProfileConfirm = useCallback((profileId: string) => {
    setNewChatProfileModalOpen(false);
    const settle = profileChoiceResolverRef.current;
    if (!settle) {
      return;
    }
    profileChoiceResolverRef.current = null;
    settle(profileId);
  }, []);

  // 弹框取消：仅关闭弹框并以「未选择」收口，不创建对话、不写入全局变量、不发送
  const handleNewChatProfileCancel = useCallback(() => {
    setNewChatProfileModalOpen(false);
    const settle = profileChoiceResolverRef.current;
    if (!settle) {
      return;
    }
    profileChoiceResolverRef.current = null;
    settle(null);
  }, []);

  // ：发送被拦截时的用户反馈回调（SenderBox 内 300ms 节流后调用）——
  //   替代原“静默吞回车/吞点击”：目标会话锁定时用户可感知为何发不出去
  const handleSendBlocked = useCallback(
    (reason: 'locked' | 'empty') => {
      if (reason === 'locked') {
        if (activeQuestionId) {
          questionRef.current?.();
          return;
        }
        messageApi.warning('当前会话正在回复中，请先停止或等待完成后再发送');
      }
    },
    [messageApi, activeQuestionId],
  );

  const handleSwitchConversation = useCallback(
    (id: string) => {
      switchConversation(id);
    },
    [switchConversation],
  );

  const clearDeletedConversations = useCallback(async (ids: string[]) => {
    forgetTasks(ids);
    for (const id of ids) {
      draftsRef.current.delete(id);
      taskDrafts.current.delete(id);
      queuedResendsRef.current.delete(id);
    }
    await forget(ids);
  }, [forget, forgetTasks]);
  const handleRemoveConversation = useCallback(async (id: string) => {
    if (await deleteConversation(id)) await clearDeletedConversations([id]);
  }, [deleteConversation, clearDeletedConversations]);

  // 清理对话（会话批量清理）：执行 + 四类反馈分支（success/warning/error/info）
  const handleCleanupConfirm = useCallback(
    async (options: ConversationCleanupOptions) => {
      try {
        const result = await cleanupConversations(options);
        await clearDeletedConversations(result.deletedIds);
        const { deletedCount, skippedRunningIds, failedItems } = result;
        if (deletedCount === 0 && failedItems.length > 0) {
          // 全部失败：弹窗保持打开可重试
          messageApi.error('清理失败，请重试');
        } else if (failedItems.length > 0) {
          // 部分失败：成功的已生效，失败的保留原状
          messageApi.warning(`已清理 ${deletedCount} 个会话，${failedItems.length} 个清理失败`);
          setCleanupOpen(false);
        } else if (deletedCount === 0 && skippedRunningIds.length === 0) {
          // 竞态空结果：确认可用到执行之间候选清空（幂等无害）
          messageApi.info('没有符合条件的会话');
          setCleanupOpen(false);
        } else {
          messageApi.success(
            skippedRunningIds.length > 0
              ? `已清理 ${deletedCount} 个会话，已跳过 ${skippedRunningIds.length} 个运行中会话`
              : `已清理 ${deletedCount} 个会话`,
          );
          setCleanupOpen(false);
        }
      } catch (err) {
        messageApi.error(err instanceof Error ? err.message : '清理失败，请重试');
      }
    },
    [cleanupConversations, messageApi, clearDeletedConversations],
  );

  const [split, setSplit] = useState(false);
  const [overlay, setOverlay] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setOverlay(entry.contentRect.width < 740));
    observer.observe(stageRef.current!);
    return () => observer.disconnect();
  }, []);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [assistant] = useState(createAssistantSession);
  useEffect(() => {
    window.addEventListener('smart-edit-configured', assistant.newConversation);
    return () => {
      window.removeEventListener('smart-edit-configured', assistant.newConversation);
      assistant.close();
    };
  }, [assistant]);
  const showHistory = useCallback(() => setDirectory(null), []);
  const insertPath = useCallback((path: string) => draftActions.current?.append(path), []);
  const dismissPanel = useCallback(() => setPanel(null), []);
  const [quick, setQuick] = useState<typeof conversations | null>(null);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1180);
  useEffect(() => {
    const resize = () => setNarrow(window.innerWidth < 1180);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useLayoutEffect(() => setPanel(current => current === 'tasks' ? null : current), [draftKey]);
  const { activeTaskView, openTask, closePanel, activeDelegateCallId } = executorRecords;
  const selectProject = useCallback(async (id: string) => {
    const rows = await selectHistory(id);
    if (!rows) return;
    const previous = id ? lastViewed.current.get(id) : conversationId;
    const next = rows.find(row => row.id === previous)?.id ?? (id ? rows[0]?.id ?? null : null);
    setDirectory(id && id !== 'none' ? 'auto' : null);
    if (!next || next !== conversationId) switchConversation(next);
    if (overlay) setOverlayOpen(false);
    if (!next) requestAnimationFrame(() => draftActions.current?.focus());
  }, [selectHistory, conversationId, switchConversation, overlay]);
  const browseProject = useCallback(async (projectId: string, remote: boolean) => {
    if (projectId !== filter && !await selectHistory(projectId)) return;
    setDirectory(remote ? 'ssh' : 'local');
    if (split || narrow) {
      setPanel(null);
      closePanel();
    }
    setSidebarOpen(true);
    setOverlayOpen(true);
  }, [closePanel, narrow, split, filter, selectHistory]);
  const recordOpen = EXECUTOR_RECORD_PANEL_ENABLED && !!activeTaskView && activeTaskView.conversationId === conversationId;
  const switchLayout = useCallback((next: boolean) => {
    setSplit(next);
    if (next) {
      setPanel(null);
      closePanel();
      setOverlayOpen(false);
    }
  }, [closePanel]);
  const collapsed = !(overlay ? overlayOpen : sidebarOpen) || ((split || narrow) && (!!panel || recordOpen));
  const toggleSidebar = useCallback(() => {
    if (collapsed && (narrow || split)) {
      setPanel(null);
      closePanel();
    }
    if (overlay) setOverlayOpen(collapsed);
    else setSidebarOpen(collapsed);
  }, [collapsed, narrow, split, overlay, closePanel]);
  const directoryOpen = !collapsed && directory === 'ssh' && filter === project?.id;
  const togglePanel = useCallback((next: Panel) => {
    closePanel();
    setPanel(prev => prev === next ? null : next);
  }, [closePanel]);
  const openProject = useCallback(() => {
    if (project) void browseProject(project.id, !project.isLocal && target?.kind !== 'local');
  }, [project, target?.kind, browseProject]);
  const revealWorkspace = useRevealWorkspace();
  const [searchRequest, requestSearch] = useState<import('./ProjectSearch').SearchRequest>();
  useEffect(() => {
    if (!directory) requestSearch(undefined);
  }, [directory, filter]);
  const searchProject = browsing ?? project;
  const canFindFiles = !!(searchProject?.path || searchProject?.ssh);
  const findFiles = useCallback(async (mode: 'find' | 'replace' | 'names' = 'find') => {
    if (!searchProject || !canFindFiles) return;
    const ssh = browsing && directory ? directory === 'ssh' :
      !!searchProject.ssh && (!isAbsoluteDirectory(searchProject.path) || target?.kind !== 'local');
    revealWorkspace();
    await browseProject(searchProject.id, ssh);
    requestSearch({ projectId: searchProject.id, mode });
  }, [searchProject, canFindFiles, browsing, directory, target?.kind, browseProject, revealWorkspace]);
  useProjectSearchKeys(canFindFiles, findFiles);
  const openQuestion = useCallback(() => questionRef.current?.(), []);
  const openAssistantSettings = useCallback(() => handleGoToConfig('assistant'), [handleGoToConfig]);
  const openModel = useCallback(() => handleGoToConfig('model'), [handleGoToConfig]);
  const toggleDirectory = useCallback(() => {
    if (directoryOpen) showHistory();
    else if (project) void browseProject(project.id, true);
  }, [directoryOpen, showHistory, project, browseProject]);
  const senderExecution = useMemo<typeof execution>(() => ({
    draftKey, local, remote, saved, stale, target,
    select: next => {
      if (sendInFlightConversationIdsRef.current.has(draftKey)) return;
      select(next);
      if (project && (next.kind === 'ssh' || (directory && project.id === filter))) {
        void browseProject(project.id, next.kind === 'ssh');
      }
    },
  }), [draftKey, local, remote, saved, stale, target, select, project, directory, filter, browseProject]);
  const executorPanel = useMemo(() => ({
    onOpenPanel: (id: string) => { setPanel(null); openTask(id); },
    activeDelegateCallId,
  }), [activeDelegateCallId, openTask]);
  // 对话与会话任务使用同一份时间线，先用落库结果替换运行快照，再按委派批次归组。
  const records = EXECUTOR_RECORD_PANEL_ENABLED ? executorRecords.executorTaskMessages : undefined;
  const timeline = useMemo(() => groupDelegateBatches(
    mergeVirtualMessagesIntoTimeline(messages, records ?? []), records,
  ), [messages, records]);
  const runningTask = showCancel && Object.values(executorRecords.taskViews).some(task => task.status === 'running');
  const openSearch = useCallback(async () => {
    try { setQuick(await window.electronAPI.conversations.list()); }
    catch { messageApi.error('无法读取对话列表，请重试'); }
  }, [messageApi]);
  const openCleanup = useCallback(() => setCleanupOpen(true), []);
  const welcome = !messageLoading && !messages.length && !showCancel &&
    !(EXECUTOR_RECORD_PANEL_ENABLED && executorRecords.executorTaskMessages.length);

  const initialConfigChecked = useRef(false);
  useEffect(() => {
    if (configLoading || initialConfigChecked.current) return;
    initialConfigChecked.current = true;
    if (!configConfigured && !config.modelProfiles?.length) setSettingsOpen(true);
  }, [configLoading, configConfigured, config.modelProfiles]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || e.altKey ||
        (e.target instanceof Element && e.target.closest('.text-editor')) ||
        document.querySelector('[role="dialog"], .ant-image-preview-wrap, .ant-popover:not(.ant-popover-hidden)')) return;
      if (e.key === 'Escape' && (panel || recordOpen)) {
        setPanel(null);
        closePanel();
        return;
      }
      if (!e.ctrlKey && !e.metaKey) return;
      const key = e.key.toLowerCase();
      if (key === 'b' && !e.shiftKey) toggleSidebar();
      else if ((key === 'k' && !e.shiftKey) || (key === 'p' && e.shiftKey)) openSearch();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleSidebar, openSearch, panel, recordOpen, closePanel]);

  useViewerBindings({ onDock: switchLayout, conversationId, projectId: project?.id,
    onQuote: (file, excerpt) => {
      const duplicate = file.uploaded && (pendingFiles.some(item =>
        item.file.name === file.name && item.uploadedFile?.storageKey !== file.target) ||
        messages.some(m => m.attachments?.some(a => a.name === file.name && a.storageKey !== file.target)));
      const source = duplicate ? file.name + ' · ' + file.target : file.name;
      draftActions.current?.append('「' + source + '」' + excerpt + '\n');
    },
  });
  return (
    <div className="workspace" ref={stageRef}>
      <div hidden={collapsed} className="sidebar-slot">
        <Sidebar searchRequest={searchRequest} onSelectProject={selectProject} filter={filter} selectHistory={selectHistory} historyReady={historyReady}
          onBrowse={browseProject} onHistory={showHistory} directory={directory} access={access}
          onInsert={filter === project?.id && target?.kind === directory ? insertPath : undefined}
          activeMode={target?.kind} conversations={conversations} workspace={workspace} activeConversationId={conversationId}
          onNewChat={handleNewChat} onSearch={openSearch} onSettings={handleGoToConfig}
          onSwitchConversation={handleSwitchConversation} onRemoveConversation={handleRemoveConversation}
          onRename={renameConversation} onCleanupClick={openCleanup} />
      </div>
      {!collapsed && <PaneDivider pane="sidebar" />}
      <div className="workspace-body">
      <div className="workspace-toolbar" ref={setToolbar} />
      <UploadWorkspace><TerminalWorkspace workspace={terminals}>
      {/* 工具栏跨越各停靠区，视图菜单仍需读取终端和传输队列的状态。 */}
      {toolbar && createPortal(
        <ChatHeader title={activeConversation?.title || '新对话'} project={activeConversation?.projectName ?? project?.name ?? ''}
          onOpenTerminal={openTerminal}
          onProject={openProject} canFindFiles={canFindFiles} onFindFiles={() => void findFiles()}
          runState={activeQuestionId ? '等待确认' : showCancel ? runningTask ? '执行中' : '正在回复' : null}
          onQuestion={openQuestion}
          collapsed={collapsed} assistant={assistant} panel={recordOpen ? 'tasks' : panel}
          model={conversationReadiness?.profileName || (conversationModelReady && configConfigured ? '模型方案' : '配置模型')}
          onMenuClick={toggleSidebar} onPanel={togglePanel} onSearch={openSearch} onNewChat={handleNewChat}
          onSettingsClick={openModel} />, toolbar)}
      <div className="workspace-content">
      <main className="workspace-main" onPointerDown={() => { if (overlay) setOverlayOpen(false); }}>
        <QuestionDrafts conversationId={conversationId} activeId={activeQuestionId} onExpired={expireQuestion}>
          {!welcome && <ChatArea key={conversationId} messages={timeline}
            activeQuestionId={activeQuestionId} questionRef={questionRef}
            executorPanel={executorPanel} conversationId={conversationId} messageListRef={messageListRef}
            stickToBottomRef={stickToBottomRef} scrollSettleTick={scrollSettleTick}
            showScrollToBottom={showScrollToBottom} onShowScrollToBottomChange={setShowScrollToBottom}
            messageLoading={messageLoading} />}
        </QuestionDrafts>
        <SenderBox ref={draftActions} welcome={welcome} projectPath={project?.path ?? ''} execution={senderExecution}
          directoryOpen={directoryOpen} onToggleDirectory={toggleDirectory}
          value={inputValue} onChange={setInputValue} onSend={handleSend} onCancel={handleAbort}
          showCancel={showCancel} runningTask={runningTask} waiting={!!activeQuestionId} onBlocked={handleSendBlocked} canSend={canSend}
          directoryProblem={viewingTarget && !collapsed ? access.problem : undefined}
          pendingFiles={pendingFiles} onAddFiles={addPendingFiles} onRemoveFile={removePendingFile} />
      </main>
      {panel && !recordOpen && <PaneDivider key={panel} pane="inspector" />}
      {panel === 'tasks' && !recordOpen && <WorkspaceInspector
        conversationId={conversationId} messages={timeline} taskViews={executorRecords.taskViews}
        executorPanel={executorPanel} onClose={dismissPanel} />}
      <Activity mode={panel === 'assistant' && !recordOpen ? 'visible' : 'hidden'}>
        <AssistantPanel session={assistant} onClose={dismissPanel} onSettings={openAssistantSettings} />
      </Activity>
      {quick && <QuickOpen conversations={quick}
        onSelect={reveal} onClose={() => setQuick(null)}
        commands={[
          { label: '新建对话', run: handleNewChat },
          ...(canFindFiles ? [
            { label: '项目文件 · 按文件名查找', run: () => findFiles('names') },
            { label: '项目文件 · 查找内容', run: () => findFiles('find') },
            { label: '项目文件 · 查找和替换', run: () => findFiles('replace') },
          ] : []),
          ...(openTerminal ? [{ label: '打开终端窗口', run: openTerminal }] : []),
          ...(browsingRemote || projectUploads.snapshot().length ? [{ label: '打开传输队列', run: projectUploads.show }] : []),
          ...(project?.path ? [{ label: '浏览本机目录', run: () => browseProject(project.id, false) }] : []),
          ...(project?.isLocal === false && project.ssh ? [{ label: '浏览远端目录', run: () => browseProject(project.id, true) }] : []),
          { label: '智能助手', run: () => { closePanel(); setPanel('assistant'); } },
          { label: '会话任务', run: () => { closePanel(); setPanel('tasks'); } },
          { label: '人员与技能', run: () => handleGoToConfig('team') },
          { label: '记忆管理', run: () => handleGoToConfig('memory') },
          { label: '设置', run: () => handleGoToConfig('model') },
        ]} />}

      <ConfigDrawer key={conversationId}
        open={settingsOpen}
        onClose={handleCloseConfigDrawer}
        config={config}
        configLoading={configLoading}
        conversationId={conversationId}
        onSave={saveConversationConfig}
        onSaveAll={saveAllConfig}
        onReload={reloadConfig}
        activeTab={configDrawerActiveTab}
        onTabChange={handleConfigDrawerTabChange}
        onProfileBindingChanged={handleProfileBindingChanged}
      />

      <ConfigCheckModal
        open={showConfigCheckModal}
        missingItems={configCheckMissingItems}
        onClose={handleCloseConfigCheckModal}
        onGoToConfig={handleGoToConfig}
      />

      <CleanupConversationsModal
        open={cleanupOpen}
        onCancel={() => setCleanupOpen(false)}
        onOk={handleCleanupConfirm}
      />

      <NewConversationProfileModal
        open={newChatProfileModalOpen}
        profiles={newChatProfiles}
        onCancel={handleNewChatProfileCancel}
        onConfirm={handleNewChatProfileConfirm}
      />

      {recordOpen && executorRecords.activeTaskView ? (
        <><PaneDivider pane="inspector" /><ExecutorRecordDrawer
          key={executorRecords.activeTaskView.conversationId}
          taskView={executorRecords.activeTaskView}
          drafts={draftsForTasks(executorRecords.activeTaskView.conversationId)}
          onClose={executorRecords.closePanel}
          onStopTask={executorRecords.stopTask}
          onSendTaskMessage={executorRecords.sendTaskMessage}
        /></>
      ) : null}
      </div>
      </TerminalWorkspace></UploadWorkspace>
      </div>
      {browsingSsh && <ProjectConnectionStatus ssh={browsingSsh} connection={access.connection} />}
    </div>
  );
}

function ProjectConnectionStatus({ ssh, connection }: { ssh: ProjectSsh; connection?: ProjectSshEvent }) {
  const host = ssh.host.includes(':') ? `[${ssh.host}]` : ssh.host;
  const address = `${ssh.username}@${host}${ssh.port === 22 ? '' : `:${ssh.port}`}`;
  const state = connection?.state ?? 'connecting';
  const failed = state === 'retrying' || state === 'blocked';
  const label = state === 'connected' ? '已连接' : state === 'retrying' ? '连接已断开，每 10 秒重试'
    : state === 'blocked' ? sshStatus[connection?.reason ?? 'failed'] : connection ? '正在重新连接…' : '正在连接…';
  return <WorkspaceStatus>
    <footer className="project-connection" data-state={state} role="status" aria-label="项目 SSH 连接">
      {failed ? <DisconnectOutlined /> : state === 'connecting' ? <LoadingOutlined /> : <CloudServerOutlined />}
      <span className="connection-host" title={address}>SSH · {address}</span>
      <span className="connection-state">{label}</span>
      {failed && connection && <button type="button" onClick={() => window.electronAPI.ssh.selectProject(connection.projectId, true)}>
        <ReloadOutlined />立即重连
      </button>}
    </footer>
  </WorkspaceStatus>;
}
