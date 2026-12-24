import { screen, type BrowserWindow, type Rectangle } from 'electron';
import type { DesktopHost } from '../../tools/computer-use/computer-use';

// 仅在观察桌面或向主窗口操作时读取几何信息，不读取对话、选区或输入内容。
export function measureAssistantPanel() {
  const element = document.querySelector('.assistant-panel');
  const bounds = (node: Element | null | undefined) => {
    const rect = node?.getBoundingClientRect();
    return rect?.width && rect.height
      ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined;
  };
  const visibleButton = (selector: string) => {
    const control = element?.querySelector(selector);
    const rect = bounds(control);
    return rect && control?.contains(document.elementFromPoint(
      rect.x + rect.width / 2, rect.y + rect.height / 2)) ? rect : undefined;
  };
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    panel: bounds(element),
    collapse: visibleButton('button[aria-label="收起智能助手"]'),
    stop: visibleButton('button[aria-label="停止操作"],button[aria-label="停止回答"]'),
    panelFocused: !!element?.contains(document.activeElement),
  };
}

const measure = { code: '(' + measureAssistantPanel.toString() + ')()' };

export async function readAssistantHost(win: BrowserWindow): Promise<DesktopHost | undefined> {
  if (win.isDestroyed()) return;
  const handle = win.getNativeWindowHandle();
  if (!win.isVisible() || win.isMinimized()) return { handle, title: win.getTitle(), focused: false, panelFocused: false };
  const layout: ReturnType<typeof measureAssistantPanel> =
    await win.webContents.executeJavaScriptInIsolatedWorld(1001, [measure]);
  if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
  const physical = (rect: Rectangle) => process.platform === 'win32' ? screen.dipToScreenRect(win, rect) : rect;
  const { viewport, panel, panelFocused } = layout;
  const host: DesktopHost = {
    handle, title: win.getTitle(), window: physical(win.getBounds()), focused: win.isFocused(), panelFocused,
  };
  if (panel && viewport.width && viewport.height) {
    const content = physical(win.getContentBounds());
    const sx = content.width / viewport.width, sy = content.height / viewport.height;
    const toScreen = (rect: Rectangle) => {
      const left = Math.floor(rect.x * sx), top = Math.floor(rect.y * sy);
      return {
        x: content.x + left, y: content.y + top,
        width: Math.ceil((rect.x + rect.width) * sx) - left,
        height: Math.ceil((rect.y + rect.height) * sy) - top,
      };
    };
    host.panel = toScreen(panel);
    if (layout.collapse) host.collapse = toScreen(layout.collapse);
    if (layout.stop) host.stop = toScreen(layout.stop);
  }
  return host;
}
