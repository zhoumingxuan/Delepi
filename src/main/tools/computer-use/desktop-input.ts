import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type * as koffi from 'koffi';
import type { Rectangle } from 'electron';

type Point = { x: number; y: number };
type Button = 'left' | 'middle' | 'right';
type MouseInput = Point & { modifiers?: string[] };
export type DesktopInput =
  | (MouseInput & { type: 'down' | 'up'; button: Button })
  | (MouseInput & { durationMs?: number } & (
    | { type: 'move' | 'click' | 'double_click' | 'right_click' | 'middle_click' }
    | { type: 'drag'; endX: number; endY: number }
    | { type: 'scroll'; delta: number; horizontal?: boolean }
  ))
  | { type: 'type'; text: string }
  | { type: 'key'; keys: string[]; durationMs?: number }
  | { type: 'key_down'; keys: string[] }
  | { type: 'key_up'; keys: string[] };

type Key = [vk: number, mac: number, modifier?: number];
type Control = Key | Button;
interface InputDriver {
  cursor(): Point;
  pressed(control: Control): boolean;
  move(point: Point, modifiers: number, dragging?: Button): void;
  button(button: Button, down: boolean, point: Point, modifiers: number, count: number): void;
  scroll(delta: number, point: Point, modifiers: number, horizontal?: boolean): void;
  key(key: Key, down: boolean, modifiers: number): void;
  type(character: string, modifiers: number): void;
  checkAccess?(): void;
}

// Windows 虚拟键码、macOS 物理键码及修饰键掩码。文本输入独立使用 Unicode。
const keys = new Map<string, Key>(Object.entries<Key>({
  ctrl: [0x11, 59, 1 << 18], shift: [0x10, 56, 1 << 17],
  alt: [0x12, 58, 1 << 19], meta: [0x5b, 55, 1 << 20],
  enter: [13, 36], tab: [9, 48], space: [32, 49], esc: [27, 53], backspace: [8, 51],
  left: [37, 123], up: [38, 126], right: [39, 124], down: [40, 125],
  home: [36, 115], end: [35, 119], pageup: [33, 116], pagedown: [34, 121],
  insert: [45, 114], delete: [46, 117],
  ';': [186, 41], '=': [187, 24], ',': [188, 43], '-': [189, 27], '.': [190, 47],
  '/': [191, 44], '`': [192, 50], '[': [219, 33], '\\': [220, 42], ']': [221, 30], "'": [222, 39],
}));
[0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16, 6]
  .forEach((mac, i) => keys.set(String.fromCharCode(97 + i), [65 + i, mac]));
[29, 18, 19, 20, 21, 23, 22, 26, 28, 25].forEach((mac, i) => keys.set(String(i), [48 + i, mac]));
[122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111].forEach((mac, i) => keys.set('f' + (i + 1), [112 + i, mac]));
for (const [alias, name] of Object.entries({
  control: 'ctrl', cmd: 'meta', command: 'meta', win: 'meta', windows: 'meta', option: 'alt',
  return: 'enter', escape: 'esc', del: 'delete', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
})) keys.set(alias, keys.get(name)!);

const buttons: Button[] = ['left', 'right', 'middle'];
const controls = new Set<Control>(buttons);
for (const key of keys.values()) if (key[2]) controls.add(key);

function parseKeys(names: string[], modifiersOnly = false) {
  if (!Array.isArray(names) || !names.length) throw Error('请指定按键。');
  const chord = names.map(name => {
    const key = typeof name === 'string' && keys.get(name.trim().toLowerCase());
    if (!key) throw Error('不支持的按键：' + name);
    return key;
  });
  if (modifiersOnly && chord.some(key => !key[2])) throw Error('鼠标组合操作只能指定修饰键。');
  if (new Set(chord).size !== chord.length || chord.slice(0, -1).some(key => !key[2])) {
    throw Error('请按修饰键在前、主键在后的顺序指定一组按键，勿重复。');
  }
  return chord;
}

// 启动器和窗口切换可能在松键后异步接管焦点，此时读取前台窗口仍可能得到旧标识。
function maySwitchFocus(chord: Key[]) {
  const [first, last] = chord;
  if (process.platform === 'darwin') {
    return chord.length === 2 && first === keys.get('meta') && (last === keys.get('space') || last === keys.get('tab'));
  }
  if (chord.length === 1) return first === keys.get('meta');
  return chord.length === 2 && (
    (first === keys.get('meta') && last === keys.get('s')) ||
    (first === keys.get('alt') && last === keys.get('tab'))
  );
}

function windowsMonitorReader() {
  const ffi: typeof koffi = createRequire(__filename)('koffi');
  const user = ffi.load('user32.dll');
  const monitorFromRect = user.func('void * __stdcall MonitorFromRect(const int32_t *rect, uint32_t flags)');
  const getInfo = user.func('int __stdcall GetMonitorInfoW(void *monitor, void *info)');
  return ({ x, y, width, height }: Rectangle): Rectangle => {
    // DIP 往返在非整数缩放下会向外取整，仅用估算矩形选屏，实际边界取自 MONITORINFO.rcMonitor。
    const monitor = monitorFromRect(new Int32Array([x, y, x + width, y + height]), 0);
    const info = new Int32Array(10); // cbSize、rcMonitor、rcWork、dwFlags
    info[0] = info.byteLength;
    if (!monitor || !getInfo(monitor, info)) throw Error('无法读取显示器的物理边界，请重新截图。');
    const [, left, top, right, bottom] = info;
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
}

let monitorReader: ReturnType<typeof windowsMonitorReader> | undefined;
export function windowsMonitorBounds(estimated: Rectangle) {
  return (monitorReader ??= windowsMonitorReader())(estimated);
}

function windowsInput(ffi: typeof koffi): InputDriver {
  const user = ffi.load('user32.dll');
  const position = user.func('int __stdcall SetPhysicalCursorPos(int x, int y)');
  const cursor = user.func('int __stdcall GetPhysicalCursorPos(int32_t *point)');
  const state = user.func('int16_t __stdcall GetAsyncKeyState(int vk)');
  const input = ffi.struct({
    type: 'uint32_t',
    event: ffi.union({
      mouse: ffi.struct({ dx: 'int32_t', dy: 'int32_t', data: 'int32_t', flags: 'uint32_t', time: 'uint32_t', extra: 'uintptr_t' }),
      key: ffi.struct({ vk: 'uint16_t', scan: 'uint16_t', flags: 'uint32_t', time: 'uint32_t', extra: 'uintptr_t' }),
    }),
  });
  const send = user.func('__stdcall', 'SendInput', 'uint32_t', ['uint32_t', ffi.pointer(input), 'int32_t']);
  const failure = 'Windows 未接受输入，请检查当前窗口及其权限。';
  function emit(events: object[]) {
    if (send(events.length, events, input.size) !== events.length) throw Error(failure);
  }
  const mouse = (flags: number, data = 0) => ({ type: 0, event: { mouse: { flags, data } } });
  const key = (vk: number, scan: number, flags: number) => ({ type: 1, event: { key: { vk, scan, flags } } });
  return {
    cursor() {
      const point = new Int32Array(2);
      if (!cursor(point)) throw Error('无法读取鼠标位置。');
      return { x: point[0], y: point[1] };
    },
    pressed(control) {
      const vk = typeof control === 'string' ? { left: 1, right: 2, middle: 4 }[control] : control[0];
      return state(vk) < 0 || (vk === 0x5b && state(0x5c) < 0);
    },
    move({ x, y }) {
      if (!position(x, y)) throw Error(failure);
    },
    button(button, down) {
      const flag = { left: 2, right: 8, middle: 32 }[button];
      emit([mouse(down ? flag : flag * 2)]);
    },
    scroll(delta, _at, _mask, horizontal) { emit([horizontal ? mouse(0x1000, 120 * delta) : mouse(0x0800, -120 * delta)]); },
    key([vk], down) {
      const extended = (vk >= 33 && vk <= 40) || vk === 45 || vk === 46 || vk === 0x5b;
      emit([key(vk, 0, (extended ? 1 : 0) | (down ? 0 : 2))]);
    },
    type(character) {
      // KEYEVENTF_UNICODE 的 wScan 按 UTF-16 码元传递，代理对一次送入输入队列。
      const events = [];
      for (let i = 0; i < character.length; i++) {
        const unit = character.charCodeAt(i);
        events.push(key(0, unit, 4), key(0, unit, 6));
      }
      const sent = send(events.length, events, input.size);
      if (sent % 2) emit([events[sent]]);
      if (sent !== events.length) throw Error(failure);
    },
  };
}

function macInput(ffi: typeof koffi): InputDriver {
  const cg = ffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const cf = ffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const point = ffi.struct({ x: 'double', y: 'double' });
  const allowed = cg.func('bool CGPreflightPostEventAccess()');
  const create = cg.func('void *CGEventCreate(void *)');
  const cursor = cg.func('CGEventGetLocation', point, ['void *']);
  const keyState = cg.func('bool CGEventSourceKeyState(int32_t, uint16_t)');
  const buttonState = cg.func('bool CGEventSourceButtonState(int32_t, uint32_t)');
  const flagState = cg.func('uint64_t CGEventSourceFlagsState(int32_t)');
  const mouse = cg.func('CGEventCreateMouseEvent', 'void *', ['void *', 'uint32_t', point, 'uint32_t']);
  const clicks = cg.func('void CGEventSetIntegerValueField(void *, uint32_t, int64_t)');
  const scroll = cg.func('void *CGEventCreateScrollWheelEvent2(void *, uint32_t, uint32_t, int32_t, int32_t, int32_t)');
  const location = cg.func('CGEventSetLocation', 'void', ['void *', point]);
  const keyboard = cg.func('void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)');
  const flags = cg.func('void CGEventSetFlags(void *, uint64_t)');
  const unicode = cg.func('void CGEventKeyboardSetUnicodeString(void *, size_t, const uint16_t *)');
  const post = cg.func('void CGEventPost(uint32_t, void *)');
  const release = cf.func('void CFRelease(void *)');
  function emit(event: unknown, mask: number, configure?: (value: unknown) => void) {
    if (!event) throw Error('macOS 无法创建输入事件。');
    try { flags(event, mask); configure?.(event); post(0, event); }
    finally { release(event); }
  }
  return {
    checkAccess() {
      if (!allowed()) throw Error('请在 macOS「隐私与安全性 → 辅助功能」中允许 Delepi 控制电脑。');
    },
    cursor() {
      const event = create(null);
      if (!event) throw Error('无法读取鼠标位置。');
      try { return cursor(event); }
      finally { release(event); }
    },
    pressed(control) {
      if (typeof control === 'string') return buttonState(0, buttons.indexOf(control));
      return control[2] ? !!(Number(flagState(0)) & control[2]) : keyState(0, control[1]);
    },
    move(at, mask, dragging) {
      const kind = dragging ? { left: 6, right: 7, middle: 27 }[dragging] : 5;
      emit(mouse(null, kind, at, dragging ? buttons.indexOf(dragging) : 0), mask);
    },
    button(button, down, at, mask, count) {
      const kind = { left: 1, right: 3, middle: 25 }[button] + (down ? 0 : 1);
      emit(mouse(null, kind, at, buttons.indexOf(button)), mask, e => clicks(e, 1, count));
    },
    scroll(delta, at, mask, horizontal) {
      const event = horizontal ? scroll(null, 1, 2, 0, -delta, 0) : scroll(null, 1, 1, -delta, 0, 0);
      emit(event, mask, e => location(e, at));
    },
    key([, code], down, mask) { emit(keyboard(null, code, down), mask); },
    type(character, mask) {
      const data = Buffer.from(character, 'utf16le');
      const send = (down: boolean) => emit(keyboard(null, 0, down), mask, e => unicode(e, character.length, data));
      send(true);
      send(false);
    },
  };
}

let driver: InputDriver | undefined;
export function supportsDesktopInput() {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function getDriver(): InputDriver {
  if (driver) return driver;
  if (!supportsDesktopInput()) throw Error('当前系统不支持桌面输入。');
  // 主进程按 CommonJS 发布，运行时加载原生模块，避免构建工具内联其加载器。
  const ffi: typeof koffi = createRequire(__filename)('koffi');
  driver = process.platform === 'win32' ? windowsInput(ffi) : macInput(ffi);
  return driver;
}

export function cursorPosition(): Point {
  return getDriver().cursor();
}

// 仅本实例成功按下的键和按钮可以释放。持久按住的修饰键可复用于后续组合操作。
export class DesktopInputSession {
  private readonly held = new Set<Control>();
  private point: Point = { x: 0, y: 0 };
  private flags = 0;
  private epoch = 0;
  private running = false;
  private signal?: AbortSignal;
  private readonly abort = () => this.releaseAll();

  get holding(): boolean { return this.held.size > 0; }

  private press(control: Control, count = 1) {
    if (this.held.has(control)) throw Error('此按键已按下，请先松开。');
    const device = getDriver();
    if (device.pressed(control)) throw Error('该按键正被占用，请松开后重试。');
    if (typeof control === 'string') device.button(control, true, this.point, this.flags, count);
    else {
      const flags = this.flags | (control[2] ?? 0);
      device.key(control, true, flags);
      this.flags = flags;
    }
    this.held.add(control);
  }

  private release(control: Control, count = 1) {
    if (!this.held.has(control)) return;
    const device = getDriver();
    if (typeof control === 'string') device.button(control, false, this.point, this.flags, count);
    else {
      const flags = this.flags & ~(control[2] ?? 0);
      device.key(control, false, flags);
      this.flags = flags;
    }
    this.held.delete(control);
  }

  releaseAll(): void {
    this.epoch++;
    this.signal?.removeEventListener('abort', this.abort);
    this.signal = undefined;
    // 退出时可能没有下一次清理机会。只重试未成功松开的键，不重复发送已成功的松开事件。
    for (let attempt = 0; attempt < 2 && this.holding; attempt++) {
      for (const control of [...this.held].reverse()) {
        try { this.release(control); } catch { /* 单键失败不阻断其他释放。 */ }
      }
    }
  }

  async perform(action: DesktopInput, signal: AbortSignal, checkFocus: (inProgress: boolean) => void): Promise<'recheck_focus' | void> {
    if (this.running) throw Error('上一项桌面操作尚未完成。');
    this.running = true;
    const epoch = this.epoch;
    const check = (inProgress: boolean) => {
      signal.throwIfAborted();
      if (this.epoch !== epoch) throw Error('桌面输入已停止。');
      checkFocus(inProgress);
    };
    const wait = async (ms: number) => {
      while (ms > 0) {
        const slice = Math.min(ms, 25);
        await delay(slice, undefined, { signal });
        check(true);
        ms -= slice;
      }
    };
    try {
      check(false);
      const device = getDriver();
      device.checkAccess?.();
      if (signal !== this.signal) {
        this.signal?.removeEventListener('abort', this.abort);
        this.signal = signal;
        signal.addEventListener('abort', this.abort, { once: true });
      }
      const duration = 'durationMs' in action ? action.durationMs ?? 0 : 0;
      if (!Number.isSafeInteger(duration) || duration < 0) throw Error('按住时间须为非负整数毫秒。');
      for (const control of controls) {
        if (!this.held.has(control) && device.pressed(control)) throw Error('检测到其他输入，请松开按键或鼠标后重试。');
      }
      if (action.type === 'type') {
        if (typeof action.text !== 'string' || !action.text) throw Error('请输入文本。');
        let count = 0;
        for (const character of action.text) {
          if (count && count % 32 === 0) await wait(8);
          device.type(character, this.flags);
          count++;
        }
        return;
      }
      if (action.type === 'key' || action.type === 'key_down' || action.type === 'key_up') {
        const chord = parseKeys(action.keys);
        if (action.type === 'key_up') {
          if (chord.some(key => !this.held.has(key))) throw Error('只能松开当前助手按住的键。');
          for (let i = chord.length - 1; i >= 0; i--) this.release(chord[i]);
        } else {
          const added = chord.filter(key => !key[2] || !this.held.has(key));
          for (const key of added) this.press(key);
          if (action.type === 'key_down') return;
          if (duration) await wait(duration);
          for (const key of added.reverse()) this.release(key);
        }
        if (!this.holding && maySwitchFocus(chord)) return 'recheck_focus';
        return;
      }

      const { x, y } = action;
      const coordinates = action.type === 'drag' ? [x, y, action.endX, action.endY] : [x, y];
      if (!coordinates.every(n => Number.isInteger(n) && Math.abs(n) <= 0x7fffffff)) throw Error('无效的屏幕坐标。');
      if (action.type === 'scroll' && (!Number.isInteger(action.delta) || !action.delta || Math.abs(action.delta) * 120 > 0x7fffffff)) {
        throw Error('滚动量须为非零整数。');
      }
      if (action.type === 'down' || action.type === 'up') {
        if (!buttons.includes(action.button)) throw Error('不支持的鼠标按键。');
        if (action.type === 'up' && !this.held.has(action.button)) throw Error('只能松开当前助手按住的鼠标按键。');
      }
      const temporary = action.modifiers?.length ? parseKeys(action.modifiers, true).filter(key => !this.held.has(key)) : [];
      for (const key of temporary) this.press(key);
      const move = (at: Point) => {
        device.move(at, this.flags, buttons.find(button => this.held.has(button)));
        this.point = at;
      };
      const travel = async (start: Point, end: Point, ms: number) => {
        const steps = Math.max(1, Math.ceil(ms / 12));
        for (let i = 1; i <= steps; i++) {
          await wait(Math.round(i * ms / steps) - Math.round((i - 1) * ms / steps));
          move({
            x: Math.round(start.x + (end.x - start.x) * i / steps),
            y: Math.round(start.y + (end.y - start.y) * i / steps),
          });
        }
      };
      if (action.type === 'move' && duration) await travel(device.cursor(), { x, y }, duration);
      else move({ x, y });
      switch (action.type) {
        case 'move': break;
        case 'down': this.press(action.button); break;
        case 'up': this.release(action.button); break;
        case 'scroll':
          device.scroll(action.delta, this.point, this.flags, action.horizontal);
          if (duration) await wait(duration);
          break;
        case 'drag':
          this.press('left');
          await travel(this.point, { x: action.endX, y: action.endY }, duration || 144);
          this.release('left');
          break;
        case 'click': case 'double_click': case 'middle_click': case 'right_click': {
          const button = action.type === 'right_click' ? 'right' : action.type === 'middle_click' ? 'middle' : 'left';
          const count = action.type === 'double_click' ? 2 : 1;
          for (let i = 1; i <= count; i++) {
            if (i > 1) await wait(60);
            this.press(button, i);
            if (duration) await wait(duration);
            this.release(button, i);
          }
          break;
        }
        default: throw Error('不支持此鼠标操作。');
      }
      for (const key of temporary.reverse()) this.release(key);
    } catch (error) {
      this.releaseAll();
      throw error;
    } finally {
      this.running = false;
      if (!this.held.size) {
        this.signal?.removeEventListener('abort', this.abort);
        this.signal = undefined;
      }
    }
  }
}
