/**
 * 主进程入口
 * 创建 BrowserWindow，初始化数据库、注册 IPC 处理器、挂载客户端自动更新调度
 */

import { app, BrowserWindow, dialog, screen } from 'electron';
import path from 'path';
import { IPC_DIALOG } from '@shared/ipc-channels';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { getDb } from './db/sqlite-adapter';
import {
  resetInterruptedRuntimeState,
  listConversations,
  listStoredExecutionLogPaths,
  listTeamMembers,
} from './db';
import { repairInterruptedBatch } from './modules/task-server/recovery';
import { tasks } from './modules/task-server/client';
import { createWorkspaceLifecycle } from './ipc/workspace-lifecycle';
import { createWorkspaceManager, launchFiles, type WindowRequest } from './ipc/workspace-windows';
import { registerWindowIpc } from './ipc/workspace-handlers';
import { registerIpcHandlers, writeMainLog } from './ipc/ipc-handlers';
import { configManager } from './modules/config/config-manager';
import { pythonManager } from './modules/python';
import { initUpdateManager, disposeUpdateManager } from './modules/update';
import { stopWatchService } from './modules/watch/watch-service';
import {
  PRELOAD_PATH_SEGMENT,
  PRELOAD_FILE_NAME,
  RENDERER_PATH_SEGMENT,
  RENDERER_INDEX_FILE,
} from './constants';
import { resolveConversationsRootDir } from './utils/storage-paths';
import {
  ensureAllMemberRoleSkillsDirs,
  syncAllRoleSkillsFromTemplate,
} from './modules/skill-system/role-skills';
console.log('[sandbox-diag] ELECTRON_DISABLE_SANDBOX =', process.env.ELECTRON_DISABLE_SANDBOX ?? '(unset)');

// writeMainLog 位于 ./ipc/ipc-handlers.ts 并导出：
// IPC handler 层错误（如 file:upload catch）与 log:renderer 渲染端转发
// 与本文件启动链/运行期日志共用同一持久日志出口 userData/logs/main.log。

// 启动健壮性：全局异常日志记录（防止启动/运行期异常静默丢失）
process.on('unhandledRejection', (reason) => {
  writeMainLog('ERROR', 'process.unhandledRejection', '未处理的 Promise rejection', reason);
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  writeMainLog('ERROR', 'process.uncaughtException', '未捕获异常', err);
  console.error('[uncaughtException]', err);
});

const lifecycle = createWorkspaceLifecycle(app);
const pendingFiles = new WeakMap<BrowserWindow, WindowRequest[]>();
const workspaces = createWorkspaceManager(app, {
  create: createWindow,
  bind(window, open) {
    const uploads = registerWindowIpc(window, open);
    lifecycle.bind(window, uploads);
    const contents = window.webContents;
    pendingFiles.set(window, []);
    contents.on('did-start-navigation', event => {
      if (event.isMainFrame && !event.isSameDocument && !pendingFiles.has(window)) pendingFiles.set(window, []);
    });
    contents.ipc.on(IPC_DIALOG.EDITOR_READY, event => {
      if (event.senderFrame !== contents.mainFrame) return;
      const queue = pendingFiles.get(window);
      pendingFiles.delete(window);
      queue?.forEach(item => contents.send(IPC_DIALOG.OPEN_EDITOR, item));
    });
  },
  async load(window, request) {
    if (!request.file) await ensureChatServices();
    if (!window.isDestroyed()) loadWorkspace(window, request);
  },
  async duplicate(window) {
    await dialog.showMessageBox(window, {
      type: 'error', title: 'Delepi', message: 'Delepi 主窗口已打开',
      detail: '只能打开一个主窗口。你可以同时打开多个文件编辑器。', buttons: ['确定'], noLink: true,
    });
  },
  async deliver(window, request) {
    if (!request.file) await ensureChatServices();
    if (window.isDestroyed()) return;
    if (!request.file) window.setTitle('Delepi');
    const queue = pendingFiles.get(window);
    if (queue) queue.push(request);
    else window.webContents.send(IPC_DIALOG.OPEN_EDITOR, request);
  },
}, launchFiles(process.argv, process.cwd(), process.defaultApp));

function createWindow({ file }: WindowRequest): BrowserWindow {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  const minWidth = Math.min(900, width);
  const minHeight = Math.min(600, height);
  return new BrowserWindow({
    width: Math.min(1440, Math.max(minWidth, width - 32)),
    height: Math.min(900, Math.max(minHeight, height - 32)),
    minWidth,
    minHeight,
    title: file ? path.basename(file) + ' — Delepi' : 'Delepi',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? true : {
      color: '#00000000', symbolColor: '#53647d', height: 48,
    },
    webPreferences: {
      preload: path.join(__dirname, '..', PRELOAD_PATH_SEGMENT, PRELOAD_FILE_NAME),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
      sandbox: false,
    },
  });
}

function loadWorkspace(mainWindow: BrowserWindow, request: WindowRequest) {
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
  });

  // 启动健壮性：渲染进程运行期异常/事件日志监听
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    writeMainLog(
      'ERROR',
      'webContents.did-fail-load',
      `errorCode=${errorCode} errorDescription=${errorDescription} url=${validatedURL} isMainFrame=${isMainFrame}`,
    );
  });
  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    writeMainLog(
      'ERROR',
      'webContents.preload-error',
      `preloadPath=${preloadPath}`,
      error,
    );
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    writeMainLog(
      'ERROR',
      'webContents.render-process-gone',
      `reason=${details.reason} exitCode=${details.exitCode}`,
    );
  });
  mainWindow.webContents.on('unresponsive', () => {
    writeMainLog('WARN', 'webContents.unresponsive', '渲染进程无响应');
  });

  // 开发环境加载 Vite dev server，生产环境加载打包文件
  // VITE_DEV_SERVER_URL 是 Electron+Vite 框架运行时的必要依赖，不可去除
  const hash = new URLSearchParams(request).toString();
  if (process.env.VITE_DEV_SERVER_URL) {
    const url = new URL(process.env.VITE_DEV_SERVER_URL);
    url.hash = hash;
    mainWindow.loadURL(url.href);
    if (!request.file) mainWindow.webContents.openDevTools();
  } else {
    mainWindow
      .loadFile(path.join(__dirname, '..', RENDERER_PATH_SEGMENT, RENDERER_INDEX_FILE), { hash })
      .catch((err) => {
        writeMainLog('ERROR', 'loadFile', '页面加载失败', err);
      });
  }
}

/**
 * 启动期清空各会话 tasks 目录内的残留快照。
 * 强杀客户端时轮末收尾（finished 收尾快照 + 批次消息落库 + 清空 tasks）全部缺失，
 * tasks/{toolCallId}/snapshot.json 会残留 init/running 状态；重启后 conv:get-messages
 * 读取残留快照，导致该会话永久显示"执行任务中"。
 * 此处在窗口创建前遍历 conversations 根目录下各会话子目录，仅对真实存在且名为 tasks
 * 的子目录执行"递归删除 + 重建空目录"的清空（与 main-agent.ts resetConversationTasksDir
 * 同构）；uploads/output 等其余目录不受影响。
 */
async function cleanupStaleTasksDirsOnStartup(): Promise<void> {
// 豁免：库内 tool 消息
  //   execution_log_path 引用的任务现场目录（tasks/<delegateCallId>/，运行期 apiErrorHit
  //   豁免保留的磁盘现场）不参与启动清空重建——保证报错轮日志路径重启后持续有效；
  //   未被引用的残留照常清理。
  let preservedTaskDirKeys = new Set<string>();
  try {
    preservedTaskDirKeys = collectPreservedTaskDirKeys();
  } catch (err) {
    // 引用清单构建失败（库读取异常）→ 退化为原无条件清理（不因豁免逻辑阻断既有修复）
    writeMainLog('WARN', 'cleanupStaleTasksDirsOnStartup', 'execution_log_path 引用清单构建失败，退化为无条件清理', err);
  }
  const conversationsRootDir = resolveConversationsRootDir();
  const conversationEntries = await readdir(conversationsRootDir, {
    withFileTypes: true,
  }).catch(() => null);
  if (!conversationEntries) {
    // conversations 根目录不存在（如首次启动）时无需清理
    return;
  }

  for (const conversationEntry of conversationEntries) {
    if (!conversationEntry.isDirectory()) continue;
    const conversationDir = path.join(conversationsRootDir, conversationEntry.name);
    try {
      const tasksEntry = (await readdir(conversationDir, { withFileTypes: true }))
        .find((entry) => entry.name === 'tasks' && entry.isDirectory());
      if (!tasksEntry) continue;
      const tasksDir = path.join(conversationDir, tasksEntry.name);
      const tasksSubEntries = await readdir(tasksDir, { withFileTypes: true });
      const preservedCount = tasksSubEntries.filter(
        (entry) => entry.isDirectory()
          && preservedTaskDirKeys.has(path.resolve(path.join(tasksDir, entry.name)).toLowerCase()),
      ).length;
      if (preservedCount === 0) {
        await rm(tasksDir, { recursive: true, force: true });
        await mkdir(tasksDir, { recursive: true });
        continue;
      }
      // 存在被库内 execution_log_path 引用的任务现场：仅清空未被引用的残留条目，
      // 被引用的现场目录原样保留（豁免；下次成功轮末照常统一清理）
      writeMainLog('INFO', 'cleanupStaleTasksDirsOnStartup',
        `会话 tasks 含 API 报错保留现场（${preservedCount} 个目录），启动清理豁免: ${tasksDir}`);
      for (const subEntry of tasksSubEntries) {
        if (subEntry.isDirectory()
          && preservedTaskDirKeys.has(path.resolve(path.join(tasksDir, subEntry.name)).toLowerCase())) {
          continue;
        }
        await rm(path.join(tasksDir, subEntry.name), { recursive: true, force: true });
      }
    } catch (err) {
      // 单个会话 tasks 清理失败（如 Windows 文件占用）时仅记录告警，不阻断启动
      console.warn(`[StartupCleanup] 清理会话 tasks 目录失败，已跳过: ${conversationDir}`, err);
    }
  }
}

/**
 * 豁免支撑：库内 tool 消息引用的 execution_log_path → 其所在任务现场目录
 * （tasks/<delegateCallId>）归一化键集合（path.resolve + 小写，Windows 路径归一）。
 * cleanupStaleTasksDirsOnStartup 据此豁免被引用现场的清空重建，保证报错轮日志路径
 * 重启后持续有效（启动清理对报错保留现场豁免）。
 */
function collectPreservedTaskDirKeys(): Set<string> {
  const keys = new Set<string>();
  for (const logPath of listStoredExecutionLogPaths()) {
    if (typeof logPath !== 'string' || !logPath) {
      continue;
    }
    keys.add(path.resolve(path.dirname(logPath)).toLowerCase());
  }
  return keys;
}

function healOrphanToolCallMessages() {
  let total = 0;
  for (const conversation of listConversations()) {
    try {
      total += repairInterruptedBatch(conversation.id);
    } catch (error) {
      writeMainLog('WARN', 'healOrphanToolCallMessages', '补记中断任务失败 ' + conversation.id, error);
    }
  }
  return total;
}

app.whenReady().then(() => {
  if (!workspaces.primary) return;
  writeMainLog('INFO', 'whenReady', '启动链开始');
  try {
    lifecycle.menu();
    writeMainLog('INFO', 'Menu.setApplicationMenu', 'OK');
  } catch (err) {
    writeMainLog('ERROR', 'Menu.setApplicationMenu', '失败', err);
  }
  // 初始化数据库
  try {
    getDb();
    writeMainLog('INFO', 'getDb', 'OK');
  } catch (err) {
    writeMainLog('ERROR', 'getDb', '失败', err);
  }
  // 初始化配置
  try {
    configManager.reload();
    writeMainLog('INFO', 'configManager.reload', 'OK');
  } catch (err) {
    writeMainLog('ERROR', 'configManager.reload', '失败', err);
  }

  workspaces.start();
});

// 仅打开文件时跳过任务修复、技能同步、邮件轮询和更新检查。首次显示聊天的窗口共用同一轮初始化。
let chatReady: Promise<void> | undefined;
function ensureChatServices() {
  return chatReady ??= startChatServices();
}

async function startChatServices() {
  try {
    resetInterruptedRuntimeState();
    writeMainLog('INFO', 'resetInterruptedRuntimeState', 'OK');
  } catch (err) {
    writeMainLog('ERROR', 'resetInterruptedRuntimeState', '失败', err);
  }

  // 在首次读取对话或提交新消息之前，给上次未完成的工具调用补记取消结果。
  try {
    const healedToolMessageCount = healOrphanToolCallMessages();
    writeMainLog('INFO', 'healOrphanToolCallMessages', `OK 补记消息条数=${healedToolMessageCount}`);
  } catch (err) {
    writeMainLog('ERROR', 'healOrphanToolCallMessages', '失败', err);
  }

// 人员专属技能库启动保障（roles/<昵称>/skills）：
// 1) 先把源码模板目录中的技能同步到 userData 运行目录（只补缺失、绝不覆盖已沉淀内容）；
// 2) 再按 team_members 当前人员逐个确保 roles/<昵称>/skills 目录存在。
// 两步均 try-catch 包裹，失败仅记日志不阻断启动。
  try {
    const roleSkillsSync = await syncAllRoleSkillsFromTemplate();
    writeMainLog(
      'INFO',
      'syncRoleSkillsFromTemplate',
      `OK template=${roleSkillsSync.templateRootDir} runtime=${roleSkillsSync.runtimeRootDir} copiedSkills=${roleSkillsSync.copiedSkillCount}`,
    );
  } catch (err) {
    writeMainLog('ERROR', 'syncRoleSkillsFromTemplate', '失败（不阻断启动）', err);
  }
  try {
    const roleSkillMembers = listTeamMembers();
    const roleSkillNicknames = roleSkillMembers
      .map((member) => member.nickname)
      .filter((nickname): nickname is string => typeof nickname === 'string' && nickname.trim().length > 0);
    const roleSkillEnsure = await ensureAllMemberRoleSkillsDirs(roleSkillNicknames);
    writeMainLog(
      'INFO',
      'ensureMemberRoleSkillsDirs',
      `OK ensured=${roleSkillEnsure.ensured} failed=${roleSkillEnsure.failed} members=${roleSkillNicknames.length}`,
    );
  } catch (err) {
    writeMainLog('ERROR', 'ensureMemberRoleSkillsDirs', '失败（不阻断启动）', err);
  }

  // 清空各会话 tasks 目录残留快照（必须在 createWindow 之前完成，
  // 防止首次 conv:get-messages 读到残留 snapshot.json 导致会话永久显示"执行任务中"）
  try {
    await cleanupStaleTasksDirsOnStartup();
    writeMainLog('INFO', 'cleanupStaleTasksDirsOnStartup', 'OK');
  } catch (err) {
    writeMainLog('ERROR', 'cleanupStaleTasksDirsOnStartup', '失败', err);
  }

  // 后台异步初始化 Python 内置环境（不阻塞窗口创建）
  let useBuiltinPython = true;
  try {
    useBuiltinPython = configManager.getSettings().useBuiltinPython;
    writeMainLog('INFO', 'getSettings', `OK useBuiltinPython=${useBuiltinPython}`);
  } catch (err) {
    // configManager 未就绪时默认使用内置 Python
    writeMainLog('ERROR', 'getSettings', '失败，默认使用内置 Python', err);
  }
  if (useBuiltinPython) {
    pythonManager.init().then(() => tasks.configure()).catch((err) => {
      writeMainLog('ERROR', 'pythonManager.init', '初始化失败', err);
      console.error('[PythonManager] 初始化失败:', err);
    });
    writeMainLog('INFO', 'pythonManager.init', '已发起异步初始化（不阻塞窗口创建）');
  } else {
    writeMainLog('INFO', 'pythonManager.init', '跳过（useBuiltinPython=false）');
  }

  if (draining) return;
  registerIpcHandlers(workspaces.openResult);

  // 客户端自动更新：启动缓存扫描（判定/清理）+ 30 秒首检调度（异步，不阻塞窗口创建）
  void initUpdateManager()
    .then(() => writeMainLog('INFO', 'initUpdateManager', 'OK'))
    .catch((err) => writeMainLog('ERROR', 'initUpdateManager', '失败', err));
}

let draining = false;
app.on('will-quit', event => {
  if (!workspaces.primary || draining) return;
  draining = true;
  if (chatReady) {
    disposeUpdateManager();
    stopWatchService();
  }
  const stopped = tasks.shutdown();
  if (stopped) {
    event.preventDefault();
    void stopped.then(() => app.quit());
  }
});

app.on('window-all-closed', () => app.quit());
