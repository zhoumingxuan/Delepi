/**
 * 跨进程共享的 IPC 通道常量定义
 * 所有主进程 ↔ 渲染进程通信通道的统一管理
 * 主进程、preload 和渲染进程均从此文件导入
 */

// --- 聊天相关 IPC 通道 ---
export const IPC_CHAT = {
  VIEWING: 'chat:viewing',
  FINISHED: 'chat:finished',
  REVEAL: 'chat:reveal',
  /** 发送消息并启动流式对话 */
  SEND: 'chat:send',
  ANSWER_QUESTION: 'chat:answer-question',
  /** 中止当前对话 */
  ABORT: 'chat:abort',
  /** 思考内容推送（主→渲染） */
  THINKING: 'chat:thinking',
  /** 流式 chunk 推送（主→渲染） */
  CHUNK: 'chat:chunk',
  /** 工具调用通知（主→渲染） */
  TOOL_CALL: 'chat:tool-call',
  /** 工具调用结果（主→渲染） */
  TOOL_RESULT: 'chat:tool-result',
  /** 对话完成通知（主→渲染） */
  DONE: 'chat:done',
  /** 对话标题生成完成通知（主→渲染，首轮触发） */
  TITLE: 'chat:title',
  /** 错误通知（主→渲染） */
  ERROR: 'chat:error',
  /** 上下文压缩通知（主→渲染） */
  COMPRESSION: 'chat:compression',
  /**
   * 用户消息创建事件（主→渲染）
    * 由主进程真实推送（main-agent.ts 对应 emit → ipc-handlers.ts 白名单转发）
   * 用于 replaceLatestLocalUser 将 status='local' 的本地乐观消息替换为服务端真实消息
   */
  USER_MESSAGE_CREATED: 'chat:user-message-created',
  /**
    * Assistant 消息两态事件（主→渲染）
   * - STARTED: 初始化 assistant message（status='loading'）
   * - DONE: 标记 status='success' 或 'error'
    * 由主进程真实推送（main-agent.ts 对应 emit → ipc-handlers.ts 白名单转发）
   */
  ASSISTANT_STARTED: 'chat:assistant-started',
  ASSISTANT_DONE: 'chat:assistant-done',
  /** Tool 消息创建事件（主→渲染）， */
  TOOL_MESSAGE_CREATED: 'tool.message.created',
  /**
   * 对话被中止事件（主→渲染）
   * 已由主进程真实推送（main-agent.ts 对应 emit → ipc-handlers.ts 白名单转发）
    * 消息标记：markRunningMessagesAbortedInList 将 loading 态消息标记为 aborted
   */
  ABORTED: 'chat:aborted',
  /** 批次完成事件（主→渲染） */
  TOOL_BATCH_COMPLETED: 'tool.batch.completed',
} as const;

// --- 配置相关 IPC 通道 ---
export const IPC_CONFIG = {
  /** 获取配置 */
  GET: 'config:get',
  /** 保存配置 */
  SAVE: 'config:save',
  /** 重新加载配置 */
  RELOAD: 'config:reload',
  /** 列出全部模型档案与当前激活档案 id（渲染→主，invoke） */
  PROFILES_LIST: 'config:profiles-list',
  PROFILES_SET_MODE: 'config:profiles-set-mode',
  /** 另存为模型档案：主进程把当前生效配置快照为新档案，同名覆盖（渲染→主，invoke） */
  PROFILES_SAVE: 'config:profiles-save',
  /** 删除模型档案；删除激活方案时激活自动转移至剩余第一个方案并应用其 15 键（事务整体成功或整体回滚）（渲染→主，invoke） */
  PROFILES_DELETE: 'config:profiles-delete',
  /** 切换模型档案：带 conversationId → 只写该会话方案绑定；不带 → 事务写 15 键 + activeProfileId（渲染→主，invoke） */
  PROFILES_SWITCH: 'config:profiles-switch',
  /** 导出模型档案到 JSON 文件（渲染→主，invoke：main 直调另存为对话框，ModelProfile 原样序列化落盘） */
  PROFILES_EXPORT: 'config:profiles-export',
  /** 从 JSON 文件导入模型档案（渲染→主，invoke：12 配置键白名单容错提取+补位，新 uuid 追加，不自动激活） */
  PROFILES_IMPORT: 'config:profiles-import',
  /**
   * 会话模型配置就绪检查（渲染→主，invoke）
   * 参数 { conversationId? } → ConversationModelReadiness：带 conversationId = 该会话已落库的绑定方案；
   * 缺省 = 新建对话将要绑定的方案。与 chat:send 运行期取值同一解析函数（唯一数据源）。
   */
  CONVERSATION_READINESS: 'config:conversation-readiness',
} as const;

// --- 对话管理 IPC 通道 ---
export const IPC_CONV = {
  /** 获取对话列表 */
  LIST: 'conv:list',
  /** 创建对话 */
  CREATE: 'conv:create',
  /** 新建对话前置检查（渲染→主，invoke）：返回是否需用户选择方案及当前方案列表 */
  CREATE_PRECHECK: 'conv:create-precheck',
  /** 删除对话 */
  DELETE: 'conv:delete',
  /** 获取对话消息列表 */
  GET_MESSAGES: 'conv:get-messages',
  /** 对话摘要更新推送（主→渲染），用于同步 isRunning/title 等列表态 */
  UPDATED: 'conv:updated',
  /** 重命名对话（渲染→主，invoke）：先安全关闭在途标题生成，再写入自定义标题（不动 updated_at/is_running） */
  RENAME: 'conv:rename',

  /** 批量清理（清理对话）：条件预览统计（渲染→主，invoke；纯只读不删数据） */
  CLEANUP_PREVIEW: 'conv:cleanup-preview',
  /** 批量清理（清理对话）：执行清理（渲染→主，invoke；主进程实时重算候选集并跳过运行中会话） */
  CLEANUP: 'conv:cleanup',
} as const;

// --- 执行子智能体 IPC 通道 ---
export const IPC_EXECUTOR = {
  /**
   * 执行子智能体任务记录渲染信号（主→渲染）
   * 由 executor-task-record-store 内建 200ms leading+trailing 节流发射（终态立即冲刷）；
   * 极小载荷（conversationId/delegateCallId/taskId/latestSeq/status/updatedAt，<200B），
   * 不携带过程内容——渲染端收到信号后按 latestSeq 主动增量拉取 GET_TASK_RECORD。
   */
  RECORD_SIGNAL: 'executor:record-signal',
  /**
   * 执行子智能体任务记录增量查询（渲染→主，invoke）
   * 请求 { conversationId, delegateCallId, sinceSeq? }（缺省/0=全量）；
   * 返回 ExecutorTaskRecordQueryResult（seq>sinceSeq 条目 ∪ running 草稿恒返 + reset 兜底）。
   * 无 isRunning 门禁（终态记录在轮末清理前均可查，供完成后回看）。
   */
  GET_TASK_RECORD: 'executor:get-task-record',
  /**
   * 执行子智能体任务级隔离停止（渲染→主，invoke）
   * 请求 { conversationId, delegateCallId }；返回 { stopped, taskName }。
   * 仅停止该委派任务（任务级 AbortController 精确取消），不影响同会话其他并发任务；
   * 仅当同一 conversationId 内已无其他 running 任务（本次整体执行内未终态任务数归零）时，
   * 才联动本会话整体执行收尾（abortConversationRun + chat:aborted），其他并发会话零影响。
   */
  STOP_TASK: 'executor:stop-task',
  /**
   * 执行子智能体任务级交互消息（渲染→主，invoke）
   * 请求 { conversationId, delegateCallId, message }；返回 { accepted, reason? }。
   * 消息仅进入目标任务的排队队列（与 stopExecutorTask 同构的任务级隔离寻址），
   * 在执行子智能体安全点（思考段结束/工具批次结束）注入该任务模型上下文；
   */
  SEND_TASK_MESSAGE: 'executor:send-task-message',
} as const;

// --- 本地文件相关 IPC 通道 ---
export const IPC_FILE = {
  /** 使用系统默认应用打开本地文件或目录 */
  OPEN: 'file:open',
  /**
   * 上传单个文件到对话 uploads 目录（主进程落盘）
   * 参数 FileUploadParams：{ conversationId, name, size, contentType, data: string(Base64) | ArrayBuffer | Uint8Array | number[] }
   * 返回 FileUploadResult：{ file: ChatUploadedFile }
   * ）
    * - 防御：data 优先为 Base64 字符串（IPC 结构化克隆纯字符串传输，规避 ArrayBuffer 序列化断点），
   *   主进程 fileInputToBuffer 同时兼容 Base64 string 与 ArrayBuffer/Uint8Array/number[]（向后兼容）
    * - 入口校验 conversationId 非空、name 非空、data 非空；整体 try/catch，
   *   失败写入 userData/logs/main.log（ERROR 级）后 rethrow；可预期错误带稳定错误码（ERR_FILE_UPLOAD_*）
   * - 文件数限制：单次请求（当前待发送附件列表）上限 MAX_UPLOAD_COUNT=10，由渲染端预检拦截；主进程不按 uploads 目录累计存量拒绝。
   * - 落盘 conversations/{conversationId}/uploads/{fileId}.{ext}（原始展示名写入同名 .json 元数据）
   */
  UPLOAD: 'file:upload',
  /**
   * 列出对话 uploads 目录下的所有已上传文件
   * 参数 FileListParams：{ conversationId }
   * 返回 FileListResult：{ files: ChatUploadedFile[] }
   * ）
   * - 扫描 conversations/{conversationId}/uploads/ 目录
   * - 过滤 .json manifest 文件，仅返回实际文件条目
   * - 按文件名解析 {fileId}-{name}.{ext}，从 stat 读取 size/mtime
   */
  LIST: 'file:list',
  /**
   * 删除已上传的单个文件（磁盘 + manifest 一并清理）
   * 参数 FileDeleteParams：{ conversationId, storageKey }
   * 返回 FileDeleteResult：{ success: boolean }
   * ）
   * - 校验 storageKey 前缀属于当前 conversationId 的 uploads/（防止越权删除）
   * - rm(filePath, force) + rm(metaPath, force)
   */
  DELETE: 'file:delete',
  /**
    * 读取已上传文件的二进制内容（用于切换会话时重建 ObjectURL 预览）
   * 参数 FileReadParams：{ conversationId, storageKey }
   * 返回 FileReadResult：{ data: ArrayBuffer, contentType: string, name: string, size: number }
   * 
    * 本客户端无 static token 鉴权,直接通过 IPC 读取已上传文件到 ArrayBuffer
   * - 校验 storageKey 前缀属于当前 conversationId 的 uploads/(防越权读取)
   * - 主进程用 readFile 读取磁盘内容,IPC 序列化 ArrayBuffer 回前端
   */
  READ: 'file:read',
  /**
    * 孤儿清理（手动触发）
   * 参数 FileCleanupOrphansParams：{}
   * 返回 FileCleanupOrphansResult：{ removedConversationIds, scannedCount, removedCount }
   * - 主进程扫描 bin/conversations/ 目录,与 SQLite conversations 表比对
   * - 删除 SQLite 中无引用的会话目录（含 uploads/ + tasks/ + manifest.json）
   * - 防御性:每个被删目录必须在 bin/conversations/ 内（isPathInsideDir 校验）
   */
  CLEANUP_ORPHANS: 'file:cleanup-orphans',
} as const;


export const IPC_SSH = {
  CHECK: 'ssh:check',
  SAVE: 'ssh:save-credentials',
  FORGET: 'ssh:forget-credentials',
  SELECT_PROJECT: 'ssh:select-project',
  PROJECT_STATE: 'ssh:project-state',
  TERMINAL: 'ssh:terminal',
  TERMINAL_EVENT: 'ssh:terminal-event',
} as const;

export const IPC_PROJECTS = {
  LOAD: 'projects:load',
  SAVE: 'projects:save',
  ASSIGN: 'projects:assign',
  REMOVE: 'projects:remove',
} as const;

export const IPC_PROJECT_FILES = {
  CHANGED: 'project-files:changed',
  ASSISTANT_EVENT: 'project-files:assistant-event',
  SMART_EDIT: 'project-files:smart-edit',
  REFRESH_REMOTE: 'project-files:refresh-remote',
  CHECK_ROOT: 'project-files:check-root',
  VERSIONS: 'project-files:versions',
  CHANGES: 'project-files:changes',
  GIT: 'project-files:git',
  TASK_ENDED: 'project-files:task-ended',
  MODIFY: 'project-files:modify',
  SAVE_AS: 'project-files:save-as',
  SELECT_DOWNLOAD: 'project-files:select-download',
  DOWNLOAD: 'project-files:download',
  REVEAL_DOWNLOAD: 'project-files:reveal-download',
  SELECT_UPLOAD: 'project-files:select-upload',
  CHECK_UPLOADS: 'project-files:check-uploads',
  PASTE_FILES: 'project-files:paste-files',
  UPLOAD: 'project-files:upload',
  CANCEL_UPLOAD: 'project-files:cancel-upload',
  UPLOAD_PROGRESS: 'project-files:upload-progress',
  UPLOAD_HISTORY: 'project-files:upload-history',
  LIST: 'project-files:list', READ: 'project-files:read', SAVE: 'project-files:save',
  SEARCH_READ: 'project-files:search-read',
  SAVE_WORD: 'project-files:save-word',
  PREVIEW: 'project-files:preview', COPY: 'project-files:copy', SAVE_COPY: 'project-files:save-copy',
} as const;

// --- Python 内置环境 IPC 通道 ---
export const IPC_PYTHON = {
  /** 下载/安装 Python（渲染→主，invoke） */
  DOWNLOAD: 'python:download',
  /** 选择自定义 Python 解释器路径（渲染→主，invoke） */
  SELECT_CUSTOM: 'python:select-custom',
} as const;


// --- 自定义技能 IPC 通道（内置9标签只读锁定，自定义标签/模板管理） ---
export const IPC_SKILLS = {
  /** 列出内置9标签（只读，含归属）与自定义标签元数据+上限（渲染→主，invoke） */
  LIST: 'skills:list',
  /** 新建/编辑自定义技能标签与模板（渲染→主，invoke）：写 settings customSkillTags 键 + userData 模板文件，成功后刷新主智能体 query_skill enum */
  SAVE: 'skills:save',
  /** 删除自定义技能标签（渲染→主，invoke）：连带删除 userData 模板目录，成功后刷新主智能体 query_skill enum */
  DELETE: 'skills:delete',
  /** 读取技能模板内容（builtin=fileName 白名单+覆写优先；custom=slug 回显，未写过模板返回空；渲染→主，invoke） */
  READ_TEMPLATE: 'skills:read-template',
  /** 保存内置技能模板覆写（content=null 恢复默认并删除覆写文件；渲染→主，invoke） */
  SAVE_BUILTIN_OVERRIDE: 'skills:save-builtin-override',
} as const;

// --- 人员管理 IPC 通道（team_members + team_member_skills 读写；昵称唯一由主进程应用层事务内查重保证，不落数据库约束） ---
export const IPC_TEAM = {
  ROLES: 'team:roles',
  /** 人员列表（渲染→主，invoke）：参数 { keyword? }，keyword 命中「人员昵称」或「职业」即保留；返回 { members } */
  LIST: 'team:list',
  /** 新增人员并绑定基础技能标签（渲染→主，invoke）：昵称重复抛中文错误；人员行与技能行同事务 */
  CREATE: 'team:create',
  /** 修改人员（含改名与技能标签覆盖；渲染→主，invoke）：改名后技能标签随迁；返回 { member } */
  UPDATE: 'team:update',
  /** 删除人员（人员行 + 技能标签行同事务删除；渲染→主，invoke）：返回 { nickname } */
  DELETE: 'team:delete',
  /** 基础技能标签可选项（渲染→主，invoke）：固定返回内置基础技能集合 BUILTIN_EXECUTOR_TASK_TAGS 结果 { tags } */
  SKILL_TAGS: 'team:skill-tags',
  /** 人员专属沉淀技能清单（只读；渲染→主，invoke）：参数 { nickname }，返回 { skills: [{ dirName, name, applicableConditions, skillDir }] } */
  MEMBER_SKILLS: 'team:member-skills',
} as const;

// --- 记忆管理 IPC 通道（memories 表：只读列表 / 按ID查询 / 手动批量记录 / 删除前引用预览 / 删除） ---
export const IPC_MEMORY = {
  /**
   * 记忆列表（渲染→主，invoke；纯只读 SQL，不更新 last_queried_at、不写读取日志）
   * 参数 { type?, keyword?, startTime?, endTime?, sortDirection?（desc=创建时间从新到旧，默认）, page?, pageSize? }
   * 返回 { ok, code, message, records: MemoryRecordView[], total, page, pageSize }
   */
  LIST: 'memory:list',
  /**
   * 按记忆ID查询（渲染→主，invoke；复用仓储 queryMemoriesByIds）
   * 参数 { ids: number[] }；返回 { ok, code, message, records, missing_ids }
   * 说明：查询命中会更新 last_queried_at 并写读取日志，与编排者 query_memories 工具语义一致；
   *      未命中的ID进入 missing_ids，即界面上的「记忆失效」标识来源。
   */
  QUERY: 'memory:query',
  /**
   * 手动批量记录记忆（渲染→主，invoke；复用仓储 recordMemories）
   * 参数 { memories: [{ type, title, content, applicable_scenes, related_ids }] }
   * 返回 { ok, code, message, index, field, records }；整批 fail-fast，记忆ID由服务端预分配。
   */
  RECORD: 'memory:record',
  /**
   * 删除前引用预览（渲染→主，invoke；纯只读）
   * 参数 { ids: number[] }；返回 { ok, code, message, items: [{ id, exists, referencedBy }] }
   */
  REFERENCES: 'memory:references',
  /**
   * 删除记忆（渲染→主，invoke；复用仓储 deleteMemories）
   * 参数 { ids: number[] }；返回 { ok, code, message, items, deletedIds }
   * 物理删除；该记忆作为来源与目标的关联记录在同一事务内一并清理，删除前引用它的其它记忆ID在
   * items[].referenced_by 中回显。
   */
  DELETE: 'memory:delete',
} as const;

// --- 渲染端日志转发 IPC 通道 ---
export const IPC_LOG = {
  /**
   * 渲染端日志转发（渲染→主，invoke）
   * 参数：{ level: 'INFO' | 'WARN' | 'ERROR', stage: string, message: string, err?: { message, stack } }
   * 主进程写入 userData/logs/main.log 持久日志（writeMainLog）
   * 渲染端上传失败等异常不再止于 console.error（打包版不可见），统一落主进程持久日志
   */
  RENDERER: 'log:renderer',
} as const;

// --- 对话框 IPC 通道 ---
export const IPC_DIALOG = {
  OPEN_MAIN: 'dialog:open-main',
  SHOW_WORKSPACE: 'dialog:show-workspace',
  EDITOR_READY: 'dialog:editor-ready',
  OPEN_EDITOR: 'dialog:open-editor',
  PANEL_VISIBILITY: 'dialog:panel-visibility',
  WINDOW_SYMBOL_COLOR: 'dialog:window-symbol-color',
  /** 打开文件选择对话框（渲染→主，invoke） */
  SHOW_OPEN: 'dialog:show-open',
} as const;

// --- 值守模式 IPC 通道（：服务骨架，零网络；preload 暴露随开放） ---
export const IPC_WATCH = {
  /**
   * 开启值守（渲染→主，invoke）
   * ：开关在界面置灰，主进程侧为 stub（本地归一化 → 凭据自检 stub → 恒回落关闭）
   * ：前置校验 + IMAP/SMTP 真实自检 + 时间游标基线 + 启动轮询；自检在途期间被
   * watch:stop / 应用退出关闭的开启事务经世代化作废（不复活、不写任何终态）
   */
  START: 'watch:start',
  /**
   * 关闭值守（渲染→主，invoke）
   * 清定时器 + 写回 watchEnabled=false（仅用户关闭动作）+ 世代化作废在途开启事务
   * + 刷新工具清单（send_email 声明层联动）；在途注入 run 不受影响（30 分钟硬超时自治）
   */
  STOP: 'watch:stop',
  /**
   * 查询值守运行状态（渲染→主，invoke）
   * 返回 { status: 'closed'|'starting'|'running'|'suspended', enabled }； status 恒 closed
   */
  STATUS: 'watch:status',
  /**
   * 指令邮件解析成功后通知渲染层切换会话（主→渲染，send）。
   * 载荷 WatchCommandNavigationPayload：{ conversationId, conversationTitle, commandType,
   * requestId, subject, receivedAtIso }。
   * 仅 send_message / new_conversation 两类指令会推送；role 过滤 / 主题过滤 / 发件人拒绝 /
   * 非指令四类邮件在解析前即被拦截，永不推送（watch-service 单点判定）。
   */
  COMMAND_NAVIGATE: 'watch:command-navigate',
} as const;

// --- 客户端自动更新 IPC 通道（v1：检查/下载/取消/安装/快照 + 状态推送） ---
export const IPC_UPDATE = {
  /** 请求一次检查（手动/自动/恢复；渲染→主，invoke） */
  CHECK: 'update:check',
  /** 请求下载指定版本（渲染→主，invoke） */
  DOWNLOAD: 'update:download',
  /** 取消当前下载（渲染→主，invoke） */
  CANCEL: 'update:cancel',
  /** 调起安装器（渲染→主，invoke；Windows 启动后退出应用） */
  INSTALL: 'update:install',
  /** 拉取当前快照（渲染→主，invoke；首帧对齐用） */
  GET_STATE: 'update:get-state',
  /** 状态变化推送（主→渲染，send） */
  STATE_CHANGED: 'update:state-changed',
} as const;
