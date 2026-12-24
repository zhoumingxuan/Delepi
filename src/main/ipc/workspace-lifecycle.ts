import { dialog, Menu, type App, type BrowserWindow } from 'electron';
import { latestWindow } from './workspace-windows';
import { activeConversationCount } from '../modules/chat/conversation-runtime';

type Uploads = { busy(): boolean; stop(): Promise<void>; setClosing?(value: boolean): void };

function confirmExit(window: BrowserWindow, transferring: boolean) {
  const count = activeConversationCount();
  if (!count && !transferring) return true;
  window.show();
  const message = count ? `还有 ${count} 个对话正在执行任务` : '文件正在传输';
  return dialog.showMessageBoxSync(window, {
    type: 'warning', title: '退出 Delepi', message: transferring && count ? message + '，文件正在传输' : message,
    detail: transferring ? '退出将' + (count ? '停止任务并' : '') + '取消未完成的文件传输。已完成的文件会保留。'
      : '退出会停止这些任务。要让任务继续，请返回应用并最小化窗口。',
    buttons: ['返回应用', transferring ? '停止并退出' : '停止任务并退出'], defaultId: 0, cancelId: 0, noLink: true,
  }) === 1;
}

// 应用菜单退出先确认一次。并发关闭窗口时，已发出关闭请求的窗口不再计入可接手的窗口。
export function createWorkspaceLifecycle(app: App, platform = process.platform) {
  let quitting = false;
  let stopping = false;
  const sessions = new WeakMap<BrowserWindow, Uploads>();
  function requestExit(event: Electron.Event, window: BrowserWindow, quitApp: boolean) {
    if (stopping) return event.preventDefault();
    if (quitting) return;
    const uploads = sessions.get(window);
    const busy = !!uploads?.busy();
    if (!confirmExit(window, busy)) return event.preventDefault();
    if (!busy || !uploads) {
      quitting = quitApp;
      return;
    }
    event.preventDefault();
    stopping = true;
    uploads.setClosing?.(true);
    void uploads.stop().then(() => {
      stopping = false;
      if (window.isDestroyed()) return;
      quitting = true;
      if (quitApp) app.quit();
      else window.close();
    });
  }
  app.on('before-quit', event => {
    const window = latestWindow();
    if (window) requestExit(event, window, true);
  });
  return {
    menu() {
      Menu.setApplicationMenu(platform === 'darwin' ? Menu.buildFromTemplate([
        { role: 'appMenu' }, { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'windowMenu' },
      ]) : null);
    },
    bind(window: BrowserWindow, uploads?: Uploads) {
      if (uploads) sessions.set(window, uploads);
      quitting = false;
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
        requestExit(event, window, false);
      });
      window.webContents.on('will-prevent-unload', event => {
        if (parked) window.show();
        const discard = dialog.showMessageBoxSync(window, {
          type: 'warning', title: '编辑尚未完成', message: '要放弃当前窗口中的编辑吗？',
          detail: '未保存的修改将丢失。',
          buttons: ['继续编辑', '放弃修改'], cancelId: 0, defaultId: 0, noLink: true,
        }) === 1;
        if (discard) event.preventDefault(); // Electron 取消的是页面的阻止请求。
        else {
          quitting = false;
          uploads?.setClosing?.(false);
        }
      });
    },
  };
}
