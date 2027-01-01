/**
 * Preload 脚本 - contextBridge 安全暴露 API
 *
 * electronAPI.executor.onRecordSignal(callback) / getTaskRecord(params) ——
 * 订阅任务记录渲染信号（executor:record-signal）+ 增量查询（executor:get-task-record）
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { realpathSync, watch } from 'node:fs';
import { isAbsolute } from 'node:path';
import { IPC_CHAT, IPC_CONFIG, IPC_CONV, IPC_EXECUTOR, IPC_FILE, IPC_SSH, IPC_PROJECTS, IPC_PROJECT_FILES, IPC_PYTHON, IPC_DIALOG, IPC_SKILLS, IPC_TEAM, IPC_MEMORY, IPC_LOG, IPC_WATCH, IPC_UPDATE } from '@shared/ipc-channels';
import { GET_LAST_ACTIVE_CONVERSATION } from '@shared/last-active-conversation';
import type { ModelModeRequest } from '@shared/model-mode';
import { screenLockChanged, screenLockChannel, type ScreenLockApi } from '@shared/screen-lock';
import type { ConversationCleanupOptions } from '@shared/types/conversation-cleanup';
import type {
  UpdateCheckParams,
  UpdateDownloadParams,
  UpdateInstallParams,
  UpdateStateSnapshot,
} from '@shared/types/update';
import type {
  MemoryDeleteParams,
  MemoryListParams,
  MemoryQueryParams,
  MemoryRecordParams,
  MemoryReferencesParams,
} from '@shared/types/memory';

const electronAPI = {
  openMainWindow: () => ipcRenderer.send(IPC_DIALOG.OPEN_MAIN),
  setWindowSymbolColor: (color: string) => ipcRenderer.send(IPC_DIALOG.WINDOW_SYMBOL_COLOR, color),
  panelVisibility: (name: string, visible: boolean) => ipcRenderer.send(IPC_DIALOG.PANEL_VISIBILITY, name, visible),
  showWorkspace: () => ipcRenderer.send(IPC_DIALOG.SHOW_WORKSPACE),
  editorReady: () => ipcRenderer.send(IPC_DIALOG.EDITOR_READY),
  viewing: (id: string | null) => ipcRenderer.send(IPC_CHAT.VIEWING, id),
  screenLock: {
    request: input => ipcRenderer.invoke(screenLockChannel, input),
    onChange: listener => {
      const handler = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state);
      ipcRenderer.on(screenLockChanged, handler);
      return () => { ipcRenderer.removeListener(screenLockChanged, handler); };
    },
  } satisfies ScreenLockApi,
  chat: {
    send: (params: unknown) => ipcRenderer.invoke(IPC_CHAT.SEND, params),
    answerQuestion: (params: unknown) => ipcRenderer.invoke(IPC_CHAT.ANSWER_QUESTION, params),
    abort: (conversationId: string) => ipcRenderer.send(IPC_CHAT.ABORT, conversationId),
  },
  conversations: {
    list: (projectId?: string | null) => ipcRenderer.invoke(IPC_CONV.LIST, projectId),
    create: (params?: { modelProfileId?: string; projectId?: string }) => ipcRenderer.invoke(IPC_CONV.CREATE, params),
    /** 新建对话前置检查：返回 { needsProfileSelection, profiles }（全局变量为空时需用户选择方案） */
    createPrecheck: () => ipcRenderer.invoke(IPC_CONV.CREATE_PRECHECK),
    delete: (id: string) => ipcRenderer.invoke(IPC_CONV.DELETE, id),
    getMessages: (id: string) => ipcRenderer.invoke(IPC_CONV.GET_MESSAGES, id),
    /**
     * v2恢复方案：获取上次活跃的对话ID
     * 主进程内存维护，重启后返回 null → 场景C退化
     */
    getRestoreConversationId: () => ipcRenderer.invoke(GET_LAST_ACTIVE_CONVERSATION),
/** 重命名对话（主进程先安全关闭在途标题生成再写入；返回会话摘要） */
    rename: (params: { id: string; title: string }) =>
      ipcRenderer.invoke(IPC_CONV.RENAME, params),
    /** 清理对话：条件预览统计（纯只读，不删数据） */
    cleanupPreview: (params: ConversationCleanupOptions) =>
      ipcRenderer.invoke(IPC_CONV.CLEANUP_PREVIEW, params),
    /** 清理对话：执行清理（主进程实时重算候选集，跳过运行中会话） */
    cleanup: (params: ConversationCleanupOptions) =>
      ipcRenderer.invoke(IPC_CONV.CLEANUP, params),
  },
  config: {
    get: () => ipcRenderer.invoke(IPC_CONFIG.GET),
    save: (params: unknown) => ipcRenderer.invoke(IPC_CONFIG.SAVE, params),
    reload: () => ipcRenderer.invoke(IPC_CONFIG.RELOAD),
    /**
     * 列出全部模型档案与当前激活档案 id
     * 可选 { conversationId } → 额外返回该会话的绑定视图 conversationProfile
     * （{boundProfileId, boundProfileName, boundProfileValid, activeProfileId, activeProfileName}）
     */
    listProfiles: (params?: { conversationId?: string }) => ipcRenderer.invoke(IPC_CONFIG.PROFILES_LIST, params),
    setModelMode: (params: ModelModeRequest) => ipcRenderer.invoke(IPC_CONFIG.PROFILES_SET_MODE, params),
    /**
     * 会话模型配置就绪检查（与 chat:send 运行期取值同一解析函数）
     * 可选 { conversationId } → 该会话绑定方案；缺省 → 新建对话将要绑定的方案
     * 返回 ConversationModelReadiness（无方案时 profileResolved=false 且三要素缺失全列）
     */
    getConversationReadiness: (params?: { conversationId?: string }) =>
      ipcRenderer.invoke(IPC_CONFIG.CONVERSATION_READINESS, params),
    /** 另存为模型档案：主进程把当前生效配置（九键+开关/档位）快照为新档案，同名覆盖；blank=true 时创建空白方案（9 文本键空串+开关/档位取默认值） */
    saveProfile: (params: { name: string; blank?: boolean }) => ipcRenderer.invoke(IPC_CONFIG.PROFILES_SAVE, params),
    /** 删除模型档案；删除即删除（不转移、不补选第一个方案）：被删方案若是当前选中方案则选中态置空，指向它的会话绑定一并清空（这些对话进入无方案状态） */
    deleteProfile: (params: { id: string }) => ipcRenderer.invoke(IPC_CONFIG.PROFILES_DELETE, params),
    /**
     * 切换模型档案：带 conversationId → 只写该会话的方案绑定（落库并校验写入结果）；不带 → 事务写 15 键 + activeProfileId（任一键失败整体回滚）。
     * 带 conversationId 时把该会话绑定到新方案（返回 conversationProfileId），
     * 其他会话的绑定不受影响（会话级隔离）。
     */
    switchProfile: (params: { id: string; conversationId?: string }) =>
      ipcRenderer.invoke(IPC_CONFIG.PROFILES_SWITCH, params),
    /** 导出模型档案到 JSON 文件：main 直调另存为对话框后 ModelProfile 原样序列化落盘（密钥明文，不脱敏） */
    exportProfile: (params: { profileId: string }) => ipcRenderer.invoke(IPC_CONFIG.PROFILES_EXPORT, params),
    /** 从 JSON 文件导入模型档案：白名单容错提取+补位，新 uuid 追加为新档案，不自动激活 */
    importProfile: (params: { filePath: string }) => ipcRenderer.invoke(IPC_CONFIG.PROFILES_IMPORT, params),
  },
  skills: {
    /** 列出内置9标签（只读，含归属）与自定义标签元数据+上限 */
    list: () => ipcRenderer.invoke(IPC_SKILLS.LIST),
    /** 新建/编辑自定义技能标签与模板（originalName=编辑时的原标签名；新建不传） */
    save: (params: unknown) => ipcRenderer.invoke(IPC_SKILLS.SAVE, params),
    /** 删除自定义技能标签（连带删除 userData 模板目录） */
    delete: (params: { name: string }) => ipcRenderer.invoke(IPC_SKILLS.DELETE, params),
    /** 读取技能模板内容（source=builtin：fileName 白名单+覆写优先回显；source=custom：slug 回显，未写过模板返回空） */
    readTemplate: (params: unknown) => ipcRenderer.invoke(IPC_SKILLS.READ_TEMPLATE, params),
    /** 保存内置技能模板覆写（content=null 恢复默认内容并删除覆写文件） */
    saveBuiltinOverride: (params: unknown) => ipcRenderer.invoke(IPC_SKILLS.SAVE_BUILTIN_OVERRIDE, params),
  },
  roles: (request: import('@shared/role-tools').RoleAction) => ipcRenderer.invoke(IPC_TEAM.ROLES, request),
  team: {
    /** 人员列表（按人员昵称或职业关键字过滤；含禁用成员；渲染→主，invoke） */
    list: (params?: { keyword?: string }) => ipcRenderer.invoke(IPC_TEAM.LIST, params),
    /** 新增人员并绑定基础技能标签（重名抛中文错误，人员行与技能行同事务） */
    create: (params: unknown) => ipcRenderer.invoke(IPC_TEAM.CREATE, params),
    /** 修改人员（含改名与技能标签覆盖；改名后技能标签随迁，无孤儿行） */
    update: (params: unknown) => ipcRenderer.invoke(IPC_TEAM.UPDATE, params),
    /** 删除人员及其全部基础技能标签（两表同事务） */
    delete: (params: { nickname: string }) => ipcRenderer.invoke(IPC_TEAM.DELETE, params),
    /** 基础技能标签可选项（主进程固定返回内置基础技能集合 BUILTIN_EXECUTOR_TASK_TAGS 的数组副本） */
    listSkillTags: () => ipcRenderer.invoke(IPC_TEAM.SKILL_TAGS),
    /** 人员专属沉淀技能清单（只读；roles/<昵称>/skills 扫描结果） */
    listMemberSkills: (nickname: string) => ipcRenderer.invoke(IPC_TEAM.MEMBER_SKILLS, { nickname }),
  },
  memory: {
    /** 记忆列表（只读 SQL：类型/记忆ID或标题关键字/创建时间范围/创建时间排序/分页） */
    list: (params?: MemoryListParams) => ipcRenderer.invoke(IPC_MEMORY.LIST, params),
    /** 按记忆ID查询（命中会更新最近查询时间并写读取日志；未命中ID进 missing_ids） */
    query: (params: MemoryQueryParams) => ipcRenderer.invoke(IPC_MEMORY.QUERY, params),
    /** 手动批量记录记忆（整批 fail-fast；记忆ID由服务端预分配） */
    record: (params: MemoryRecordParams) => ipcRenderer.invoke(IPC_MEMORY.RECORD, params),
    /** 删除前引用预览（纯只读；返回 referencedBy） */
    references: (params: MemoryReferencesParams) => ipcRenderer.invoke(IPC_MEMORY.REFERENCES, params),
    /** 删除记忆（物理删除；同一事务内清理其全部关联记录，回显删除前 referenced_by） */
    delete: (params: MemoryDeleteParams) => ipcRenderer.invoke(IPC_MEMORY.DELETE, params),
  },
  file: {
    open: (target: string) => ipcRenderer.invoke(IPC_FILE.OPEN, target),
    /**
     * 上传单个文件到对话 uploads 目录（主进程落盘）
     * 文件上传独立 IPC 通道
     * 防御：data 为 Base64 字符串（主进程兼容 ArrayBuffer/Uint8Array/number[] 旧格式）
     * @param params FileUploadParams: { conversationId, name, size, contentType, data }
     * @returns FileUploadResult: { file: ChatUploadedFile }
     */
    upload: (params: unknown) => ipcRenderer.invoke(IPC_FILE.UPLOAD, params),
    /**
     * 列出对话 uploads/ 目录下全部已上传文件
     * 文件上传独立 IPC 通道
     * @param params FileListParams: { conversationId }
     * @returns FileListResult: { files: ChatUploadedFile[] }
     */
    list: (params: unknown) => ipcRenderer.invoke(IPC_FILE.LIST, params),
    /**
     * 删除已上传的单个文件（磁盘 + manifest 一并清理）
     * 文件上传独立 IPC 通道
     * @param params FileDeleteParams: { conversationId, storageKey }
     * @returns FileDeleteResult: { success: boolean }
     */
    delete: (params: unknown) => ipcRenderer.invoke(IPC_FILE.DELETE, params),
    /**
     * 读取已上传文件的二进制内容(切换会话恢复待发送文件)
     * 用于在切回原会话时从主进程读取文件内容,前端用 URL.createObjectURL 重建预览
     * @param params FileReadParams: { conversationId, storageKey }
     * @returns FileReadResult: { data: ArrayBuffer, name: string, size: number }
     */
    read: (params: unknown) => ipcRenderer.invoke(IPC_FILE.READ, params),
    /**
     * 孤儿清理(手动触发)
     * 扫描 bin/conversations/ 目录,删除 SQLite 中无引用的会话目录
     * @param params FileCleanupOrphansParams: {}
     * @returns FileCleanupOrphansResult: { removedConversationIds, scannedCount, removedCount }
     */
    cleanupOrphans: (params: unknown = {}) => ipcRenderer.invoke(IPC_FILE.CLEANUP_ORPHANS, params),
  },
  executor: {
    /**
     * 订阅任务记录渲染信号（主→渲染，极小载荷 <200B）
     * 载荷 ExecutorTaskRecordSignal：{ conversationId, delegateCallId, taskId, latestSeq, status, updatedAt }
     * 信号不携带过程内容——收到后按 latestSeq 增量拉取 getTaskRecord
     * @param listener 回调函数，参数为信号载荷
     * @returns 取消监听的函数
     */
    onRecordSignal: (listener: (payload: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) =>
        listener(args[0]);
      ipcRenderer.on(IPC_EXECUTOR.RECORD_SIGNAL, handler);
      return () => {
        ipcRenderer.removeListener(IPC_EXECUTOR.RECORD_SIGNAL, handler);
      };
    },
    /**
     * 任务记录增量查询（渲染→主，invoke）
     * @param params { conversationId, delegateCallId, sinceSeq? }（缺省/0=全量）
     * @returns ExecutorTaskRecordQueryResult（found/taskName/status/latestSeq/entries/reset?）
     */
    getTaskRecord: (params: {
      conversationId: string;
      delegateCallId: string;
      sinceSeq?: number;
    }) => ipcRenderer.invoke(IPC_EXECUTOR.GET_TASK_RECORD, params),
    /**
     * 停止指定委派任务（渲染→主，invoke；任务级隔离停止——仅停止该任务，不影响其他并发任务；
     * 仅当本会话本次整体执行内已无其他 running 任务时，才联动本会话整体执行收尾）
     * @param params { conversationId, delegateCallId }
     * @returns { stopped, taskName }（双防线校验未通过时 stopped=false，幂等）
     */
    stopTask: (params: {
      conversationId: string;
      delegateCallId: string;
    }) => ipcRenderer.invoke(IPC_EXECUTOR.STOP_TASK, params),
    /**
     * 向指定委派任务发送交互消息（渲染→主，invoke；任务级隔离——消息仅进入目标任务排队队列，
     * 由执行子智能体安全点注入其模型上下文；不影响其他并发任务）
     * @param params { conversationId, delegateCallId, message }
     * @returns { accepted, reason? }（任务非 running/停止中/超长/队满等 → accepted=false）
     */
    sendTaskMessage: (params: {
      conversationId: string;
      delegateCallId: string;
      message: string;
    }) => ipcRenderer.invoke(IPC_EXECUTOR.SEND_TASK_MESSAGE, params),
  },
  ssh: {
    terminal: {
      send: (id, request) => ipcRenderer.send(IPC_SSH.TERMINAL, id, request),
      listen: (id, listener) => {
        const handler = (_event: Electron.IpcRendererEvent, key: string, data: Parameters<typeof listener>[0]) => {
          if (key === id) listener(data);
        };
        ipcRenderer.on(IPC_SSH.TERMINAL_EVENT, handler);
        return () => { ipcRenderer.off(IPC_SSH.TERMINAL_EVENT, handler); };
      },
    } satisfies import('@shared/ssh-terminal').TerminalApi,
    selectProject: (projectId: string, retry?: boolean) =>
      ipcRenderer.send(IPC_SSH.SELECT_PROJECT, projectId, retry),
    check: (target: unknown, draft?: unknown) => ipcRenderer.invoke(IPC_SSH.CHECK, target, draft),
    save: (target: unknown, draft: unknown) => ipcRenderer.invoke(IPC_SSH.SAVE, target, draft),
    forget: (target: unknown) => ipcRenderer.invoke(IPC_SSH.FORGET, target),
  },
  projects: {
    load: legacy => ipcRenderer.invoke(IPC_PROJECTS.LOAD, legacy),
    save: project => ipcRenderer.invoke(IPC_PROJECTS.SAVE, project),
    assign: (conversationId, projectId) => ipcRenderer.invoke(IPC_PROJECTS.ASSIGN, conversationId, projectId),
    remove: id => ipcRenderer.invoke(IPC_PROJECTS.REMOVE, id),
  } satisfies import('@shared/projects').ProjectsApi,
  projectFiles: {
    smartEdit: request => ipcRenderer.invoke(IPC_PROJECT_FILES.SMART_EDIT, request),
    refreshRemote: (target, folders) => ipcRenderer.invoke(IPC_PROJECT_FILES.REFRESH_REMOTE, target, folders),
    watchDirectory: (directory, changed) => {
      if (!process.isMainFrame || !isAbsolute(directory)) return;
      try {
        // Windows 短路径与变动通知返回的长路径可能不同，先统一路径再监听。
        const path = process.platform === 'win32' && directory.includes('~') ? realpathSync.native(directory) : directory;
        const watcher = watch(path, { persistent: false }, event => {
          if (event === 'rename') changed();
        });
        watcher.on('error', () => { watcher.close(); changed(); });
        return () => { watcher.close(); };
      } catch { return; }
    },
    checkRoot: target => ipcRenderer.invoke(IPC_PROJECT_FILES.CHECK_ROOT, target),
    modify: request => ipcRenderer.invoke(IPC_PROJECT_FILES.MODIFY, request),
    saveAs: file => ipcRenderer.invoke(IPC_PROJECT_FILES.SAVE_AS, file),
    selectDownload: request => ipcRenderer.invoke(IPC_PROJECT_FILES.SELECT_DOWNLOAD, request),
    download: id => ipcRenderer.invoke(IPC_PROJECT_FILES.DOWNLOAD, id),
    revealDownload: id => ipcRenderer.invoke(IPC_PROJECT_FILES.REVEAL_DOWNLOAD, id),
    pathsForUpload: files => files.map(file => webUtils.getPathForFile(file)).filter(Boolean),
    selectUploadFiles: paths => ipcRenderer.invoke(IPC_PROJECT_FILES.SELECT_UPLOAD, paths),
    checkUploads: request => ipcRenderer.invoke(IPC_PROJECT_FILES.CHECK_UPLOADS, request),
    pasteFiles: () => ipcRenderer.send(IPC_PROJECT_FILES.PASTE_FILES),
    upload: request => ipcRenderer.invoke(IPC_PROJECT_FILES.UPLOAD, request),
    cancelUpload: id => ipcRenderer.invoke(IPC_PROJECT_FILES.CANCEL_UPLOAD, id),
    uploadHistory: change => ipcRenderer.invoke(IPC_PROJECT_FILES.UPLOAD_HISTORY, change),
    onUploadProgress: listener => {
      const receive = (_event: Electron.IpcRendererEvent, data: import('@shared/project-files').UploadProgress) => listener(data);
      ipcRenderer.on(IPC_PROJECT_FILES.UPLOAD_PROGRESS, receive);
      return () => ipcRenderer.removeListener(IPC_PROJECT_FILES.UPLOAD_PROGRESS, receive);
    },
    changes: target => ipcRenderer.invoke(IPC_PROJECT_FILES.CHANGES, target),
    git: request => ipcRenderer.invoke(IPC_PROJECT_FILES.GIT, request),
    versions: request => ipcRenderer.invoke(IPC_PROJECT_FILES.VERSIONS, request),
    list: file => ipcRenderer.invoke(IPC_PROJECT_FILES.LIST, file),
    readText: (file, page, encoding) => ipcRenderer.invoke(IPC_PROJECT_FILES.READ, file, page, encoding),
    searchRead: (id, request) => ipcRenderer.invoke(IPC_PROJECT_FILES.SEARCH_READ, id, request),
    saveWord: (file, draft) => ipcRenderer.invoke(IPC_PROJECT_FILES.SAVE_WORD, file, draft),
    saveText: (file, draft) => ipcRenderer.invoke(IPC_PROJECT_FILES.SAVE, file, draft),
    preview: (file, offset) => ipcRenderer.invoke(IPC_PROJECT_FILES.PREVIEW, file, offset),
    createCopy: file => ipcRenderer.invoke(IPC_PROJECT_FILES.COPY, file),
    saveCopy: id => ipcRenderer.invoke(IPC_PROJECT_FILES.SAVE_COPY, id),
  } satisfies import('@shared/project-files').ProjectFiles,
  python: {
    download: () => ipcRenderer.invoke(IPC_PYTHON.DOWNLOAD),
    selectCustom: () => ipcRenderer.invoke(IPC_PYTHON.SELECT_CUSTOM),
  },
  dialog: {
    /**
     * 打开文件选择对话框
     * @param options Electron OpenDialogOptions
     * @returns Promise<Electron.OpenDialogReturnValue>
     */
    showOpenDialog: (options: unknown) =>
      ipcRenderer.invoke(IPC_DIALOG.SHOW_OPEN, options),
  },
  watch: {
    /**
     * 开启值守（渲染→主，invoke）
     * 主进程执行：本地校验 → IMAP/SMTP 真实自检 → 时间游标基线 → 写回 watchEnabled=true（仅用户开启动作）→ 启动递归轮询
     * @returns { ok, status, code?, message? }（自检失败回落关闭并携带稳定错误码）
     */
    start: () => ipcRenderer.invoke(IPC_WATCH.START),
    /**
     * 关闭值守（渲染→主，invoke）：清定时器、写回 watchEnabled=false（幂等）
     * @returns { ok, status }
     */
    stop: () => ipcRenderer.invoke(IPC_WATCH.STOP),
    /**
     * 查询值守运行状态（渲染→主，invoke）
     * @returns { status: 'closed'|'starting'|'running'|'suspended', enabled, lastError, watermark(恒为 null), cursor, nextPollAt, processedCount }
     */
    status: () => ipcRenderer.invoke(IPC_WATCH.STATUS),
    /**
     * 订阅「值守指令已接受，请切到目标会话」事件（主→渲染， 目标5②）
     * 载荷 WatchCommandNavigationPayload：{ conversationId, conversationTitle, commandType,
     * requestId, subject, receivedAtIso, createdNewConversation }
     * 仅 send_message / new_conversation 指令会推送；role 过滤/主题过滤/发件人拒绝/非指令四类永不推送
     * @param listener 回调函数，参数为载荷
     * @returns 取消监听的函数
     */
    onCommandNavigate: (listener: (payload: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => listener(args[0]);
      ipcRenderer.on(IPC_WATCH.COMMAND_NAVIGATE, handler);
      return () => {
        ipcRenderer.removeListener(IPC_WATCH.COMMAND_NAVIGATE, handler);
      };
    },
  },
  log: {
    /**
     * 渲染端日志转发（渲染→主，invoke）：主进程 writeMainLog 写入 userData/logs/main.log
     * 渲染端上传失败等异常经此通道落 ERROR 记录（含 err.message/stack）
     * @param params { level, stage, message, err? }
     */
    write: (params: {
      level: 'INFO' | 'WARN' | 'ERROR';
      stage: string;
      message: string;
      err?: { message: string; stack?: string };
    }) => ipcRenderer.invoke(IPC_LOG.RENDERER, params),
  },
  update: {
    /**
     * 客户端自动更新（通道字面量：update:check / update:download / update:cancel /
     * update:install / update:get-state / update:state-changed）
     */
    /** 请求一次检查（手动/自动/恢复；渲染→主，invoke） */
    check: (params?: UpdateCheckParams) => ipcRenderer.invoke(IPC_UPDATE.CHECK, params),
    /** 请求下载指定版本（渲染→主，invoke；下载在后台进行，不阻塞界面） */
    download: (params?: UpdateDownloadParams) => ipcRenderer.invoke(IPC_UPDATE.DOWNLOAD, params),
    /** 取消当前下载（渲染→主，invoke） */
    cancel: () => ipcRenderer.invoke(IPC_UPDATE.CANCEL),
    /** 调起安装器（渲染→主，invoke） */
    install: (params?: UpdateInstallParams) => ipcRenderer.invoke(IPC_UPDATE.INSTALL, params),
    /** 拉取当前快照（渲染→主，invoke；先取快照再订阅，避免首帧丢中间态） */
    getState: () => ipcRenderer.invoke(IPC_UPDATE.GET_STATE),
    /** 订阅状态变化（主→渲染）；返回取消订阅函数（与 watch.onCommandNavigate 同构） */
    onStateChanged: (listener: (snapshot: UpdateStateSnapshot) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: UpdateStateSnapshot) =>
        listener(snapshot);
      ipcRenderer.on(IPC_UPDATE.STATE_CHANGED, handler);
      return () => {
        ipcRenderer.removeListener(IPC_UPDATE.STATE_CHANGED, handler);
      };
    },
  },

  /**
   * 监听主进程推送的事件
   * @param channel IPC 通道名
   * @param listener 回调函数
   * @returns 取消监听的函数
   */
  on: (channel: string, listener: (...args: unknown[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => listener(...args);
    ipcRenderer.on(channel, handler);
    return () => {
      ipcRenderer.removeListener(channel, handler);
    };
  },
};

if (!window.opener) {
  contextBridge.exposeInMainWorld('electronAPI', electronAPI);
}

export type ElectronAPI = typeof electronAPI;
