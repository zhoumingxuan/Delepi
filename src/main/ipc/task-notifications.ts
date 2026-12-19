import { Notification, type BrowserWindow } from 'electron';
import { IPC_CHAT } from '@shared/ipc-channels';
import { latestWorkspace, latestWindow } from './workspace-windows';

const viewing = new WeakMap<BrowserWindow, string | null>();

export function registerTaskNotifications(window: BrowserWindow) {
  const owner = window.webContents;
  owner.ipc.on(IPC_CHAT.VIEWING, (event, id: string | null) => {
    if (event.senderFrame === owner.mainFrame) viewing.set(window, id);
  });
}

// 一个任务只提醒一次。当前就在看结果时不打扰，系统通知不显示对话内容。
export function notifyTaskFinished(conversationId: string, openResult: (id: string) => void) {
  const active = latestWorkspace();
  if (!latestWindow()) return;
  if (active?.isFocused()) {
    if (viewing.get(active) !== conversationId) active.webContents.send(IPC_CHAT.FINISHED, conversationId);
    return;
  }
  if (!Notification.isSupported()) return;
  const notice = new Notification({ title: 'Delepi 任务已完成', body: '点击查看结果' });
  notice.once('click', () => {
    const window = latestWorkspace();
    if (!window || window.isDestroyed()) return openResult(conversationId);
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    window.webContents.send(IPC_CHAT.REVEAL, conversationId);
  });
  notice.show();
}
