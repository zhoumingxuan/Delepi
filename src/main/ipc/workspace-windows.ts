import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App, BrowserWindow } from 'electron';

// 应用只有一个宿主。只打开文件时先显示编辑器，首次进入主界面后才接收对话事件。
// 其他文件由宿主创建原生分离窗口，编辑节点和草稿可直接移回主界面。
let host: BrowserWindow | undefined;
let editorOnly = false;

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

export function latestWindow() {
  return host;
}

export function latestWorkspace() {
  return editorOnly ? undefined : host;
}

export function sendToWorkspace(channel: string, value: unknown) {
  const window = latestWorkspace();
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    window.webContents.send(channel, value);
  }
}

export function showWindow(window: BrowserWindow) {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

export type WindowRequest = { file?: string; conversationId?: string };

type WorkspaceFactory = {
  create: (request: WindowRequest) => BrowserWindow;
  bind: (window: BrowserWindow, openWindow: () => void, request: WindowRequest) => void;
  load: (window: BrowserWindow, request: WindowRequest) => void;
  duplicate: (window: BrowserWindow) => Promise<void>;
  deliver: (window: BrowserWindow, request: WindowRequest) => void;
};

// 启动参数在发起进程的工作目录中解析。二次启动使用锁附带的数据，避免系统重排命令行参数。
export function createWorkspaceManager(app: App, factory: WorkspaceFactory, files: string[] = []) {
  const primary = app.requestSingleInstanceLock({ files });
  const pending: WindowRequest[] = [];
  let ready = false;
  let launchWithFiles = files.length > 0;
  let warning: Promise<void> | undefined;
  function show(request: WindowRequest) {
    if (!ready) {
      pending.push(request);
      return;
    }
    if (!host) {
      const window = factory.create(request);
      host = window;
      editorOnly = !!request.file;
      window.once('closed', () => { host = undefined; });
      factory.bind(window, open, request);
      factory.load(window, request);
      return;
    }
    if (request.file) return factory.deliver(host, request);
    const alreadyOpen = !editorOnly && (host.isVisible() || host.isMinimized());
    showWindow(host);
    if (editorOnly) {
      editorOnly = false;
      factory.deliver(host, request);
    } else if (alreadyOpen && !request.conversationId) {
      // 连续点击只显示一份提示。关闭主界面后因分离编辑器而隐藏的宿主可以直接恢复。
      warning ??= factory.duplicate(host).finally(() => { warning = undefined; });
    }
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
        else if (!window.isVisible()) showWindow(window);
      });
    },
  };
}
