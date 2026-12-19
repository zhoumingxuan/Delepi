import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App, BrowserWindow, WebContents } from 'electron';

// 仅工作区接收会话事件。终端和分离面板有自己的 IPC 与生命周期。
const windows = new Set<BrowserWindow>();
const editors = new Set<BrowserWindow>();

export function launchFiles(argv: string[], cwd: string, defaultApp = false) {
  const files = new Set<string>();
  for (const arg of argv.slice(defaultApp ? 2 : 1)) {
    if (!arg || arg.startsWith('-')) continue;
    try {
      const file = /^file:\/\//i.test(arg) ? fileURLToPath(arg) : resolve(cwd, arg);
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) files.add(file);
    } catch { /* 忽略无法解析的启动参数。 */ }
  }
  return [...files];
}

export function trackWorkspace(window: BrowserWindow) {
  const focus = () => {
    windows.delete(window);
    windows.add(window);
  };
  focus();
  window.on('focus', focus);
  window.once('closed', () => windows.delete(window));
}

export function workspaceCount() {
  return windows.size;
}

export function latestWindow() {
  return Array.from(windows).at(-1);
}

export function latestWorkspace() {
  return Array.from(windows).reverse().find(window => !editors.has(window));
}

export function broadcast(channel: string, value: unknown, except?: WebContents, includeEditors = false) {
  for (const window of windows) {
    if ((!includeEditors && editors.has(window)) || window.isDestroyed()) continue;
    const contents = window.webContents;
    if (contents === except || contents.isDestroyed()) continue;
    try { contents.send(channel, value); }
    catch { /* 页面可能恰好在重载，继续通知其余窗口。 */ }
  }
}

export type WindowRequest = { file?: string; conversationId?: string };

type WorkspaceFactory = {
  create: (request: WindowRequest) => BrowserWindow;
  bind: (window: BrowserWindow, openWindow: () => void, request: WindowRequest) => void;
  load: (window: BrowserWindow, request: WindowRequest) => void;
  deliver: (window: BrowserWindow, request: WindowRequest) => void;
};

// 启动参数在发起进程的工作目录中解析。二次启动使用锁附带的数据，避免系统重排命令行参数。
export function createWorkspaceManager(app: App, factory: WorkspaceFactory, files: string[] = []) {
  const primary = app.requestSingleInstanceLock({ files });
  const pending: WindowRequest[] = [];
  let ready = false;
  let launchWithFiles = files.length > 0;
  function show(request: WindowRequest) {
    if (!ready) {
      pending.push(request);
      return;
    }
    const owner = latestWindow();
    // 文件优先交给已有编辑器宿主，保持同一份编辑状态。仅打开文件时，首次新建对话才加载聊天界面。
    if (owner && (request.file || !latestWorkspace())) {
      if (!request.file) {
        editors.delete(owner);
        if (owner.isMinimized()) owner.restore();
        owner.show();
        owner.focus();
      }
      factory.deliver(owner, request);
      return;
    }
    const window = factory.create(request);
    trackWorkspace(window);
    if (request.file) {
      editors.add(window);
      window.once('closed', () => editors.delete(window));
    }
    factory.bind(window, open, request);
    factory.load(window, request);
  }
  const open = () => show({});
  const openFiles = (paths: string[]) => paths.forEach(file => show({ file }));
  if (primary) {
    openFiles(files);
    app.on('open-file', (event, file) => {
      event.preventDefault();
      const paths = launchFiles(['', file], process.cwd());
      if (!ready && paths.length) launchWithFiles = true;
      openFiles(paths);
    });
    app.on('second-instance', (_event, _args, _cwd, data) => {
      const paths = (data as { files?: string[] } | undefined)?.files;
      if (paths?.length) openFiles(paths);
      else open();
    });
  } else app.quit();
  return {
    primary, open,
    openResult: (conversationId: string) => show({ conversationId }),
    start() {
      if (!primary || ready) return;
      ready = true;
      if (!launchWithFiles) open();
      pending.splice(0).forEach(show);
      app.on('activate', () => {
        const window = latestWindow();
        if (!window) open();
        else if (!window.isVisible()) window.show();
      });
    },
  };
}
