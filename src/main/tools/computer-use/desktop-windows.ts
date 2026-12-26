import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type * as koffi from 'koffi';

export type DesktopWindow = { id: string; title: string; pid: number };
type WindowDriver = {
  list(): DesktopWindow[];
  active(title: boolean): DesktopWindow | undefined;
  hostId(handle: Buffer): string | undefined;
  bounds(id: string): Electron.Rectangle | undefined;
  activate(id: string): void;
  close(): void;
};
const missing = '目标窗口已关闭或不可用，请重新查看窗口列表。';

function windowsDriver(ffi: typeof koffi): WindowDriver {
  const user = ffi.load('user32.dll');
  const callback = ffi.proto('__stdcall', null, 'int', ['uintptr_t', 'intptr_t']);
  const enumerate = user.func('__stdcall', 'EnumWindows', 'int', [ffi.pointer(callback), 'intptr_t']);
  const foreground = user.func('uintptr_t __stdcall GetForegroundWindow()');
  const owner = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, uint32_t *)');
  const text = user.func('int __stdcall GetWindowTextW(uintptr_t, uint16_t *, int)');
  const visible = user.func('int __stdcall IsWindowVisible(uintptr_t)');
  const enabled = user.func('int __stdcall IsWindowEnabled(uintptr_t)');
  const style = user.func('int32_t __stdcall GetWindowLongW(uintptr_t, int)');
  const dwm = ffi.load('dwmapi.dll').func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t, uint32_t, void *, uint32_t)');
  let getRect: ReturnType<typeof user.func> | undefined;
  const minimized = user.func('int __stdcall IsIconic(uintptr_t)');
  const show = user.func('int __stdcall ShowWindowAsync(uintptr_t, int)');
  const focus = user.func('int __stdcall SetForegroundWindow(uintptr_t)');
  type Handle = number | bigint;
  const handles = new Map<string, Handle>();
  const pid = new Uint32Array(1);
  const cloaked = new Uint32Array(1);
  const buffer = Buffer.alloc(2048);

  function read(handle: Handle, withTitle: boolean) {
    if (!handle) return;
    const thread = owner(handle, pid);
    if (!thread || !pid[0]) return;
    const id = `win:${pid[0]}:${thread}:${handle}`;
    const title = withTitle ? buffer.toString('utf16le', 0, text(handle, buffer, buffer.length / 2) * 2) : '';
    return { id, pid: pid[0], title };
  }
  function switchable(handle: Handle) {
    if (!visible(handle) || !enabled(handle)) return false;
    const extended = style(handle, -20); // GWL_EXSTYLE
    if ((extended & 0x08000000) || ((extended & 0x80) && !(extended & 0x40000))) return false;
    return dwm(handle, 14, cloaked, cloaked.byteLength) !== 0 || !cloaked[0]; // DWMWA_CLOAKED
  }
  return {
    list() {
      const result: DesktopWindow[] = [];
      handles.clear();
      const ok = enumerate((handle: Handle) => {
        if (switchable(handle)) {
          const entry = read(handle, true);
          if (entry?.title.trim()) {
            handles.set(entry.id, handle);
            result.push(entry);
          }
        }
        return 1;
      }, 0);
      if (!ok) throw Error('无法读取桌面窗口列表。');
      return result;
    },
    active(withTitle) {
      const handle = foreground();
      if (!handle || minimized(handle)) return;
      const entry = read(handle, withTitle);
      if (entry) handles.set(entry.id, handle);
      return entry;
    },
    hostId(handle) {
      const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
      const entry = read(hwnd, false);
      if (!entry || entry.pid !== process.pid) return;
      handles.set(entry.id, hwnd);
      return entry.id;
    },
    bounds(id) {
      const handle = handles.get(id);
      if (!handle || read(handle, false)?.id !== id || !visible(handle) || minimized(handle)) return;
      if (dwm(handle, 14, cloaked, cloaked.byteLength) === 0 && cloaked[0]) return;
      // DWMWA_EXTENDED_FRAME_BOUNDS 直接给出物理像素，排除不可见的缩放边框。
      const rect = new Int32Array(4);
      if (dwm(handle, 9, rect, rect.byteLength) !== 0 || rect[2] <= rect[0] || rect[3] <= rect[1]) {
        getRect ??= user.func('int __stdcall GetWindowRect(uintptr_t, int32_t *)');
        if (!getRect(handle, rect)) return;
      }
      const [x, y, right, bottom] = rect;
      if (right > x && bottom > y) return { x, y, width: right - x, height: bottom - y };
    },
    activate(id) {
      const handle = handles.get(id);
      if (!handle || read(handle, false)?.id !== id || !switchable(handle)) throw Error(missing);
      if (minimized(handle)) show(handle, 9); // SW_RESTORE
      // Windows 可能拒绝抢占前台，最终以实际获得焦点的窗口为准。
      focus(handle);
    },
    close: () => handles.clear(),
  };
}

let macWindowSequence = 0;
function macDriver(ffi: typeof koffi): WindowDriver {
  const { BrowserWindow } = createRequire(__filename)('electron') as typeof import('electron');
  const ax = ffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
  const cf = ffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const cg = ffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const trusted = ax.func('bool AXIsProcessTrusted()');
  const createApp = ax.func('void *AXUIElementCreateApplication(int32_t)');
  const system = ax.func('void *AXUIElementCreateSystemWide()')();
  const timeout = ax.func('int AXUIElementSetMessagingTimeout(void *, float)');
  const getPid = ax.func('int AXUIElementGetPid(void *, int32_t *)');
  const copy = ax.func('int AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)');
  let readValue: ReturnType<typeof ax.func> | undefined;
  const set = ax.func('int AXUIElementSetAttributeValue(void *, void *, void *)');
  const perform = ax.func('int AXUIElementPerformAction(void *, void *)');
  const retain = cf.func('void *CFRetain(void *)');
  const release = cf.func('void CFRelease(void *)');
  const equal = cf.func('bool CFEqual(void *, void *)');
  const string = cf.func('void *CFStringCreateWithCString(void *, const char *, uint32_t)');
  const getString = cf.func('bool CFStringGetCString(void *, char *, long, uint32_t)');
  const count = cf.func('long CFArrayGetCount(void *)');
  const item = cf.func('void *CFArrayGetValueAtIndex(void *, long)');
  const lookup = cf.func('void *CFDictionaryGetValue(void *, void *)');
  const number = cf.func('bool CFNumberGetValue(void *, int, int32_t *)');
  const windows = cg.func('void *CGWindowListCopyWindowInfo(uint32_t, uint32_t)');
  const layerKey = ffi.decode(cg.symbol('kCGWindowLayer'), 'void *');
  const pidKey = ffi.decode(cg.symbol('kCGWindowOwnerPID'), 'void *');
  const yes = ffi.decode(cf.symbol('kCFBooleanTrue'), 'void *');
  const no = ffi.decode(cf.symbol('kCFBooleanFalse'), 'void *');
  const utf8 = 0x08000100;
  const keys = new Map<string, bigint>();
  const known = new Map<string, { ref: bigint; pid: number }>();
  let host: { owner: Electron.BrowserWindow; id: string } | undefined;
  const value = new Int32Array(1);
  const buffer = Buffer.alloc(4096);
  function key(name: string) {
    if (!keys.has(name)) keys.set(name, string(null, name, utf8));
    return keys.get(name)!;
  }
  // Copy 返回的对象由调用方释放，数组中的窗口只在需要复用身份时额外持有。
  function attribute<T>(ref: bigint, name: string, read: (result: bigint) => T): T | undefined {
    const out = [null] as (bigint | null)[];
    if (copy(ref, key(name), out) !== 0 || !out[0]) return;
    try { return read(out[0]); }
    finally { release(out[0]); }
  }
  function describe(ref: bigint, pid: number, withTitle: boolean) {
    // 同一窗口的 AX 引用地址可能变化，CFEqual 比较辅助功能元素本身。
    let id: string | undefined;
    for (const [candidate, saved] of known) {
      if (saved.pid === pid && equal(saved.ref, ref)) { id = candidate; break; }
    }
    if (!id) {
      id = `mac:${pid}:${++macWindowSequence}`;
      known.set(id, { pid, ref: retain(ref) });
    }
    if (!withTitle) return { id, pid, title: '' };
    timeout(ref, 0.15);
    const title = attribute(ref, 'AXTitle', title => getString(title, buffer, buffer.length, utf8)
      ? buffer.toString('utf8', 0, buffer.indexOf(0)) : '');
    return { id, pid, title: title || '无标题窗口' };
  }
  function appPids() {
    const snapshot = windows(16, 0); // kCGWindowListExcludeDesktopElements，包含最小化窗口。
    if (!snapshot) throw Error('无法读取桌面窗口列表。');
    const ids = new Set<number>();
    try {
      for (let i = 0, length = count(snapshot); i < length; i++) {
        const info = item(snapshot, i);
        const layer = lookup(info, layerKey);
        if (!layer || !number(layer, 3, value) || value[0] !== 0) continue;
        const owner = lookup(info, pidKey);
        if (owner && number(owner, 3, value) && value[0] > 0) ids.add(value[0]);
      }
    } finally { release(snapshot); }
    return ids;
  }
  function checkAccess() {
    if (!trusted()) throw Error('请在 macOS「隐私与安全性 → 辅助功能」中允许 Delepi 控制电脑。');
  }
  return {
    list() {
      checkAccess();
      const result: DesktopWindow[] = [];
      const unread = new Set<number>();
      for (const pid of appPids()) {
        const app = createApp(pid);
        if (!app) { unread.add(pid); continue; }
        try {
          timeout(app, 0.15);
          const scanned = attribute(app, 'AXWindows', list => {
            for (let i = 0, length = count(list); i < length; i++) {
              result.push(describe(item(list, i), pid, true));
            }
            return true;
          });
          if (!scanned) unread.add(pid);
        } finally { release(app); }
      }
      const current = new Set(result.map(entry => entry.id));
      for (const [id, saved] of known) {
        // AX 查询超时不能证明窗口已关闭，保留其标识直到成功枚举或进程退出。
        if (!unread.has(saved.pid) && !current.has(id)) { release(saved.ref); known.delete(id); }
      }
      return result;
    },
    active(withTitle) {
      if (!trusted() || !system) return;
      return attribute(system, 'AXFocusedApplication', app => {
        timeout(app, 0.15);
        return attribute(app, 'AXFocusedWindow', ref => {
          if (getPid(ref, value) !== 0 || value[0] <= 0) return;
          return describe(ref, value[0], withTitle);
        });
      });
    },
    hostId(handle) {
      // macOS 的 Electron 句柄是 NSView 指针。只在宿主获得焦点时关联 AX 元素。
      if (!trusted()) return;
      const focused = BrowserWindow.getFocusedWindow();
      if (focused && focused.getNativeWindowHandle().equals(handle)) {
        const current = this.active(false);
        if (current?.pid !== process.pid) return;
        host = { owner: focused, id: current.id };
        return current.id;
      }
      if (host && !host.owner.isDestroyed() && known.has(host.id) &&
        host.owner.getNativeWindowHandle().equals(handle)) return host.id;
    },
    bounds(id) {
      const saved = known.get(id);
      if (!saved || !trusted()) return;
      const { ref } = saved;
      timeout(ref, 0.15);
      if (attribute(ref, 'AXMinimized', flag => equal(flag, yes))) return;
      // AX 的 CGPoint 和 CGSize 使用全局逻辑坐标，无需按 Retina 倍率换算。
      const get = readValue ??= ax.func('bool AXValueGetValue(void *, uint32_t, void *)');
      const point = new Float64Array(2), size = new Float64Array(2);
      if (!attribute(ref, 'AXPosition', p => get(p, 1, point)) ||
          !attribute(ref, 'AXSize', s => get(s, 2, size))) return;
      const [x, y] = point, [width, height] = size;
      if (width > 0 && height > 0 && point.every(Number.isFinite) && size.every(Number.isFinite)) {
        return { x, y, width, height };
      }
    },
    activate(id) {
      checkAccess();
      const saved = known.get(id);
      if (!saved) throw Error(missing);
      timeout(saved.ref, 0.15);
      if (!attribute(saved.ref, 'AXRole', () => true)) throw Error(missing);
      const app = createApp(saved.pid);
      if (!app) throw Error(missing);
      try {
        timeout(app, 0.15);
        if (attribute(saved.ref, 'AXMinimized', flag => equal(flag, yes))) set(saved.ref, key('AXMinimized'), no);
        set(app, key('AXFrontmost'), yes);
        set(saved.ref, key('AXMain'), yes);
        perform(saved.ref, key('AXRaise'));
      } finally { release(app); }
    },
    close() {
      for (const { ref } of known.values()) release(ref);
      for (const name of keys.values()) release(name);
      if (system) release(system);
    },
  };
}

export class DesktopWindows {
  private driver?: WindowDriver;
  private get native() {
    if (!this.driver) {
      const ffi: typeof koffi = createRequire(__filename)('koffi');
      if (process.platform === 'win32') this.driver = windowsDriver(ffi);
      else if (process.platform === 'darwin') this.driver = macDriver(ffi);
      else throw Error('当前系统不支持切换桌面窗口。');
    }
    return this.driver;
  }
  list() { return this.native.list(); }
  active() { return this.native.active(true); }
  activeId() { return this.native.active(false)?.id; }
  bounds(id: string): Electron.Rectangle | undefined { return this.driver?.bounds(id); }
  hostId(handle: Buffer) {
    if (!Buffer.isBuffer(handle) || (handle.length !== 8 && handle.length !== 4)) return;
    return this.native.hostId(handle);
  }

  async activate(id: string, signal: AbortSignal): Promise<DesktopWindow> {
    signal.throwIfAborted();
    if (typeof id !== 'string' || !id) throw Error(missing);
    const driver = this.native;
    let matched = this.activeId() === id;
    if (!matched) driver.activate(id);
    const deadline = Date.now() + 1000;
    do {
      signal.throwIfAborted();
      if (this.driver !== driver) throw Error('窗口操作已结束。');
      const current = driver.active(true);
      // 切窗过渡期间可能只有一帧命中目标，确认焦点已稳定再回报成功。
      if (current?.id === id && matched) return current;
      matched = current?.id === id;
      await delay(40, undefined, { signal });
    } while (Date.now() < deadline);
    throw Error('目标窗口未获得焦点，请手动切换到该窗口后重试。');
  }

  close() {
    this.driver?.close();
    this.driver = undefined;
  }
}
