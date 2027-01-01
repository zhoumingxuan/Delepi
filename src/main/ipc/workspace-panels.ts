import type { BrowserWindow } from 'electron';
import { IPC_DIALOG, IPC_SSH } from '../../shared/ipc-channels';
import { projectSsh } from '../../shared/project-ssh';
import type { TerminalRequest } from '../../shared/ssh-terminal';
import { createTerminal } from '../modules/ssh/terminal';

export function registerWorkspacePanels(main: BrowserWindow) {
  const owner = main.webContents;
  if (process.platform !== 'darwin') {
    owner.ipc.on(IPC_DIALOG.WINDOW_SYMBOL_COLOR, (event, color: string) => {
      if (event.senderFrame !== owner.mainFrame || typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)) return;
      main.setTitleBarOverlay({ symbolColor: color });
    });
  }
  const panels = new Map<string, BrowserWindow>();
  const hidden = new Set<string>();
  owner.ipc.on(IPC_DIALOG.PANEL_VISIBILITY, (event, name: string, visible: boolean) => {
    if (event.senderFrame !== owner.mainFrame || locked || typeof visible !== 'boolean') return;
    const panel = panels.get(name);
    if (!panel || panel.isDestroyed()) return;
    if (!visible) { hidden.add(name); panel.hide(); return; }
    hidden.delete(name);
    if (panel.isMinimized()) panel.restore();
    panel.show();
    panel.focus();
  });
  const terminals = new Map<string, ReturnType<typeof createTerminal>>();
  let locked = false;

  // 分离窗口仅承载 React 面板。SSH 生命周期跟随终端标签，同一标签始终只用一条连接。
  owner.ipc.on(IPC_SSH.TERMINAL, (event, id: string, request: TerminalRequest) => {
    if (event.senderFrame !== owner.mainFrame || typeof id !== 'string' || !request) return;
    if (locked && (request.action === 'open' || request.action === 'input')) return;
    if (request.action === 'open' && !terminals.has(id)) {
      const target = projectSsh(request.target);
      if (!target) return;
      terminals.set(id, createTerminal(target, data => {
        if (!owner.isDestroyed()) owner.send(IPC_SSH.TERMINAL_EVENT, id, data);
      }));
    }
    terminals.get(id)?.receive(request);
    if (request.action === 'close') terminals.delete(id);
  });

  const panel = (url: string, name: string) => url === 'about:blank' && name.startsWith('delepi-panel-');
  owner.setWindowOpenHandler(({ url, frameName }) => {
    if (!panel(url, frameName)) return { action: 'allow' };
    if (locked) return { action: 'deny' };
    return { action: 'allow', overrideBrowserWindowOptions: {
      minWidth: 460, minHeight: 260, autoHideMenuBar: true,
      titleBarStyle: 'default', titleBarOverlay: false,
      // 空白分离页须与创建者共用渲染环境，才能迁移现有编辑节点。
      webPreferences: { sandbox: false, nodeIntegration: false, contextIsolation: true },
    } };
  });
  owner.on('did-create-window', (win, { url, frameName }) => {
    if (!panel(url, frameName)) return;
    panels.set(frameName, win);
    win.once('closed', () => { panels.delete(frameName); hidden.delete(frameName); });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    if (locked) win.hide();
  });
  function release() {
    for (const terminal of terminals.values()) terminal.close();
    terminals.clear();
    for (const win of panels.values()) win.destroy();
    panels.clear();
    hidden.clear();
  }
  owner.once('destroyed', release);
  owner.on('render-process-gone', release);
  owner.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) release();
  });
  function setLocked(next: boolean) {
    if (locked === next) return;
    locked = next;
    for (const [name, win] of panels) {
      if (locked) win.hide();
      else if (!hidden.has(name)) win.showInactive();
    }
  }
  return { setLocked, isLocked: () => locked };
}
