/**
 * Electron 环境类型声明
 *
 * executor.onRecordSignal / executor.getTaskRecord（任务记录渲染信号 + 增量查询）
 */

/** 通过 contextBridge 暴露给渲染进程的 API */
export interface ElectronAPI {
  openMainWindow: () => void;
  setWindowSymbolColor: (color: string) => void;
  editorReady: () => void;
  panelVisibility: (name: string, visible: boolean) => void;
  showWorkspace: () => void;
  viewing: (id: string | null) => void;
  screenLock: import('@shared/screen-lock').ScreenLockApi;
  roles: import('@shared/role-tools').RoleApi;
  chat: {
    send: (params: import('./ipc').ChatSendParams) => Promise<import('./ipc').ChatSendResult>;
    answerQuestion: (params: import('./ipc').ChatAnswerParams) => Promise<void>;
    abort: (conversationId: string) => void;
  };
  conversations: {
    list: (projectId?: string | null) => Promise<import('./ipc').ConversationListItem[]>;
    create: (params?: { modelProfileId?: string; projectId?: string }) => Promise<import('./ipc').ConversationListItem>;
    delete: (id: string) => Promise<void>;
    getMessages: (id: string) => Promise<unknown[]>;
    /** v2恢复方案：获取上次活跃的对话ID，主进程内存维护，重启后返回null */
    getRestoreConversationId: () => Promise<string | null>;
    /** 清理对话：条件预览统计（conv:cleanup-preview；纯只读不删数据） */
    cleanupPreview: (
      params: import('@shared/types/conversation-cleanup').ConversationCleanupOptions,
    ) => Promise<import('@shared/types/conversation-cleanup').ConversationCleanupPreview>;
    /** 清理对话：执行清理（conv:cleanup；主进程实时重算候选集并跳过运行中会话） */
    cleanup: (
      params: import('@shared/types/conversation-cleanup').ConversationCleanupOptions,
    ) => Promise<import('@shared/types/conversation-cleanup').ConversationCleanupResult>;
  };
  config: {
    get: () => Promise<import('./config').AppSettings>;
    save: (params: import('./ipc').ConfigSaveParams) => Promise<void>;
    reload: () => Promise<void>;
  };
  update: {
    /** 请求一次检查（手动/自动/恢复；渲染→主，invoke） */
    check: (params?: import('@shared/types/update').UpdateCheckParams) =>
      Promise<import('@shared/types/update').UpdateCheckResult>;
    /** 请求下载指定版本（渲染→主，invoke；后台下载不阻塞界面） */
    download: (params?: import('@shared/types/update').UpdateDownloadParams) =>
      Promise<import('@shared/types/update').UpdateDownloadResult>;
    /** 取消当前下载（渲染→主，invoke） */
    cancel: () => Promise<import('@shared/types/update').UpdateCancelResult>;
    /** 调起安装器（渲染→主，invoke） */
    install: (params?: import('@shared/types/update').UpdateInstallParams) =>
      Promise<import('@shared/types/update').UpdateInstallResult>;
    /** 拉取当前快照（渲染→主，invoke；先取快照再订阅） */
    getState: () => Promise<import('@shared/types/update').UpdateStateSnapshot>;
    /** 订阅状态变化（主→渲染）；返回取消订阅函数 */
    onStateChanged: (
      listener: (snapshot: import('@shared/types/update').UpdateStateSnapshot) => void,
    ) => () => void;
  };
  file: {
    open: (target: string) => Promise<void>;
    /**
     * 文件上传独立 IPC 通道
     * @param params FileUploadParams: { conversationId, name, size, contentType, data }
     * @returns FileUploadResult: { file: ChatUploadedFile }
     */
    upload: (params: import('./ipc').FileUploadParams) => Promise<import('./ipc').FileUploadResult>;
    /**
     * 文件上传独立 IPC 通道
     * @param params FileListParams: { conversationId }
     * @returns FileListResult: { files: ChatUploadedFile[] }
     */
    list: (params: import('./ipc').FileListParams) => Promise<import('./ipc').FileListResult>;
    /**
     * 文件上传独立 IPC 通道
     * @param params FileDeleteParams: { conversationId, storageKey }
     * @returns FileDeleteResult: { success: boolean }
     */
    delete: (params: import('./ipc').FileDeleteParams) => Promise<import('./ipc').FileDeleteResult>;
    /**
     * 文件读取 IPC 通道
     * 用于切换会话时从主进程读取已上传文件二进制,前端用 URL.createObjectURL 重建预览
     * @param params FileReadParams: { conversationId, storageKey }
     * @returns FileReadResult: { data: ArrayBuffer, name: string, size: number }
     */
    read: (params: import('./ipc').FileReadParams) => Promise<import('./ipc').FileReadResult>;
    /**
     * 孤儿清理(手动触发)
     * 扫描 bin/conversations/ 目录,删除 SQLite 中无引用的会话目录
     * @param params FileCleanupOrphansParams: {}
     * @returns FileCleanupOrphansResult: { removedConversationIds, scannedCount, removedCount }
     */
    cleanupOrphans: (params?: import('./ipc').FileCleanupOrphansParams) => Promise<import('./ipc').FileCleanupOrphansResult>;
  };
  executor: {
    /** 订阅任务记录渲染信号（executor:record-signal，极小载荷） */
    onRecordSignal: (listener: (payload: unknown) => void) => () => void;
    /** 任务记录增量查询（sinceSeq 缺省/0=全量；返回 ExecutorTaskRecordQueryResult） */
    getTaskRecord: (params: {
      conversationId: string;
      delegateCallId: string;
      sinceSeq?: number;
    }) => Promise<import('@shared/types/executor-record').ExecutorTaskRecordQueryResult>;
  };
  projects: import('@shared/projects').ProjectsApi;
  projectFiles: import('@shared/project-files').ProjectFiles;
  ssh: {
    terminal: import('@shared/ssh-terminal').TerminalApi;
    selectProject: (projectId: string, retry?: boolean) => void;
    check: (target: import('@shared/project-ssh').ProjectSsh, draft?: import('@shared/project-ssh').SshCredentials) =>
      Promise<import('@shared/project-ssh').SshCheck>;
    save: (target: import('@shared/project-ssh').ProjectSsh, draft: import('@shared/project-ssh').SshCredentials) =>
      Promise<{ authId: string; authType: import('@shared/project-ssh').SshCredentials['type'] } | { error: string }>;
    forget: (target: import('@shared/project-ssh').ProjectSsh) => Promise<void>;
  };
  python: {
    /** 下载/安装 Python */
    download: () => Promise<void>;
    /** 选择自定义 Python 解释器路径 */
    selectCustom: () => Promise<import('./python').SystemPythonInfo>;
  };
  skills: {
    /** 列出内置9标签（只读，含 fileName 与归属）与自定义标签元数据+上限 */
    list: () => Promise<unknown>;
    /** 新建/编辑自定义技能标签与模板（originalName=编辑时的原标签名；新建不传） */
    save: (params: unknown) => Promise<unknown>;
    /** 删除自定义技能标签（连带删除 userData 模板目录） */
    delete: (params: unknown) => Promise<unknown>;
    /** 读取技能模板内容（source=builtin：fileName 白名单+覆写优先；source=custom：slug 回显，未写过模板返回空） */
    readTemplate: (params: unknown) => Promise<{ success: boolean; content?: string; error?: string }>;
    /** 保存内置技能模板覆写（content=null 恢复默认并删除覆写文件；fileName 白名单校验在主进程） */
    saveBuiltinOverride: (params: unknown) => Promise<{ success: boolean; error?: string }>;
  };
  memory: {
    /** 记忆列表（只读 SQL：类型/记忆ID或标题关键字/创建时间范围/创建时间排序/分页） */
    list: (params?: import('@shared/types/memory').MemoryListParams) =>
      Promise<import('@shared/types/memory').MemoryListResult>;
    /** 按记忆ID查询（命中会更新最近查询时间并写读取日志；未命中ID进 missing_ids） */
    query: (params: import('@shared/types/memory').MemoryQueryParams) =>
      Promise<import('@shared/types/memory').MemoryQueryResult>;
    /** 手动批量记录记忆（整批 fail-fast；记忆ID由服务端预分配） */
    record: (params: import('@shared/types/memory').MemoryRecordParams) =>
      Promise<import('@shared/types/memory').MemoryRecordResult>;
    /** 删除前引用预览（纯只读；返回 referencedBy） */
    references: (params: import('@shared/types/memory').MemoryReferencesParams) =>
      Promise<import('@shared/types/memory').MemoryReferencesResult>;
    /** 删除记忆（物理删除；同一事务内清理其全部关联记录，回显删除前 referenced_by） */
    delete: (params: import('@shared/types/memory').MemoryDeleteParams) =>
      Promise<import('@shared/types/memory').MemoryDeleteResult>;
  };
  /**
   * 渲染端日志转发：渲染→主 invoke，主进程 writeMainLog 写入
   * userData/logs/main.log 持久日志。渲染端上传失败等异常经此通道落 ERROR 记录，
   * 写入打包版可见的持久日志；通道未暴露时调用方以 ?. 防御。
   */
  log: {
    write: (params: {
      level: 'INFO' | 'WARN' | 'ERROR';
      stage: string;
      message: string;
      err?: { message: string; stack?: string };
    }) => Promise<void>;
  };
  on: (channel: string, listener: (...args: unknown[]) => void) => () => void;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

export {};
