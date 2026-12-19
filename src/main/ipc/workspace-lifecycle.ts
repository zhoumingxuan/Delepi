import { dialog, Menu, type App, type BrowserWindow } from 'electron';
import { latestWindow, workspaceCount } from './workspace-windows';
import { activeConversationCount } from '../modules/chat/conversation-runtime';

function confirmExit(window: BrowserWindow) {
  const count = activeConversationCount();
  if (!count) return true;
  window.show();
  return dialog.showMessageBoxSync(window, {
    type: 'warning', title: '退出 Delepi', message: `还有 ${count} 个对话正在执行任务`,
    detail: '退出会停止这些任务。要让任务继续，请返回应用并最小化窗口。',
    buttons: ['返回应用', '停止任务并退出'], defaultId: 0, cancelId: 0, noLink: true,
  }) === 1;
}

// 应用菜单退出先确认一次。并发关闭窗口时，已发出关闭请求的窗口不再计入可接手的窗口。
export function createWorkspaceLifecycle(app: App, platform = process.platform) {
  const closing = new Set<BrowserWindow>();
  let quitting = false;
  app.on('before-quit', event => {
    const window = latestWindow();
    if (quitting || !window) return;
    if (!confirmExit(window)) return event.preventDefault();
    quitting = true;
  });
  return {
    menu(open: () => void) {
      Menu.setApplicationMenu(platform === 'darwin' ? Menu.buildFromTemplate([
        { role: 'appMenu' },
        { label: '文件', submenu: [
          { label: '新建窗口', accelerator: 'Command+N', click: open },
          { role: 'close' },
        ] },
        { role: 'editMenu' }, { role: 'windowMenu' },
      ]) : null);
    },
    bind(window: BrowserWindow, open: () => void) {
      // 分离页与主界面共享编辑节点。最后一个分离页关闭或放回前保留它的宿主。
      const detached = new Set<BrowserWindow>();
      let parked = false;
      window.on('show', () => { parked = false; });
      window.webContents.on('did-create-window', (child, data) => {
        if (data.url !== 'about:blank' || !data.frameName.startsWith('delepi-panel-editor-')) return;
        detached.add(child);
        child.once('closed', () => {
          detached.delete(child);
          if (!parked || quitting || detached.size || window.isDestroyed()) return;
          window.close();
        });
      });
      window.on('close', event => {
        if (!quitting && detached.size) {
          parked = true;
          event.preventDefault();
          window.hide();
          return;
        }
        if (closing.has(window)) return;
        if (!quitting && workspaceCount() - closing.size === 1 && !confirmExit(window)) {
          event.preventDefault();
          return;
        }
        closing.add(window);
      });
      window.once('closed', () => closing.delete(window));
      window.webContents.on('will-prevent-unload', event => {
        if (parked) window.show();
        const discard = dialog.showMessageBoxSync(window, {
          type: 'warning', title: '编辑尚未完成', message: '要放弃当前窗口中的编辑吗？',
          detail: '未保存的修改和未应用的草稿将丢失。',
          buttons: ['继续编辑', '放弃修改'], cancelId: 0, defaultId: 0, noLink: true,
        }) === 1;
        if (discard) event.preventDefault(); // Electron 取消的是页面的阻止请求。
        else {
          quitting = false;
          closing.delete(window);
        }
      });
      if (platform !== 'darwin') window.webContents.on('before-input-event', (event, key) => {
        if (key.type === 'keyDown' && key.control && !key.alt && !key.shift && !key.meta &&
            !key.isComposing && !key.isAutoRepeat && key.key.toLowerCase() === 'n') {
          event.preventDefault();
          open();
        }
      });
    },
  };
}
