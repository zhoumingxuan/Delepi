import { setTimeout as delay } from 'node:timers/promises';
import { clipboard, desktopCapturer, globalShortcut, nativeImage, powerMonitor, screen, systemPreferences,
  type Display, type NativeImage, type Rectangle, type Size } from 'electron';
import { buildDataUrl } from '../../utils/model-image';
import type { ToolResult } from '../result';
import { cursorPosition, DesktopInputSession, windowsMonitorBounds, type DesktopInput } from './desktop-input';
import { DesktopWindows } from './desktop-windows';

type Args = Record<string, unknown>;
export type DesktopHost = {
  handle: Buffer; title: string; focused: boolean; window?: Rectangle; panel?: Rectangle; collapse?: Rectangle; stop?: Rectangle; panelFocused: boolean;
};
type Frame = Size & { display: Display; monitor: Rectangle; bounds: Rectangle; focus?: string; host?: DesktopHost };
const stopShortcut = 'CommandOrControl+Shift+F12';
const maxHoldMs = 5_000;
const maxDurationMs = 10_000;

function sameRect(a?: Rectangle, b?: Rectangle) {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

function screenshotSize({ width, height }: Size, density = 1) {
  const scale = Math.min(density, Math.sqrt(1024 * 768 / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

// 将矩形的两条边分别投影，覆盖边缘的非整像素；区域与目标屏不相交时不返回坐标。
function project(rect: Rectangle | undefined, from: Rectangle, to: Rectangle): Rectangle | undefined {
  if (!rect) return;
  const sx = to.width / from.width, sy = to.height / from.height;
  const x = Math.max(to.x, Math.floor(to.x + (rect.x - from.x) * sx));
  const y = Math.max(to.y, Math.floor(to.y + (rect.y - from.y) * sy));
  const right = Math.min(to.x + to.width, Math.ceil(to.x + (rect.x + rect.width - from.x) * sx));
  const bottom = Math.min(to.y + to.height, Math.ceil(to.y + (rect.y + rect.height - from.y) * sy));
  if (right > x && bottom > y) return { x, y, width: right - x, height: bottom - y };
}

function selectedBounds(frame: Frame, value: unknown) {
  const rect = value as Rectangle;
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) ||
      rect.width <= 0 || rect.height <= 0 || rect.x < 0 || rect.y < 0 ||
      rect.x + rect.width > frame.width || rect.y + rect.height > frame.height) {
    throw Error('请在最新截图范围内指定有效区域。');
  }
  return project(rect, { x: 0, y: 0, width: frame.width, height: frame.height }, frame.bounds)!;
}

function cropNative(image: NativeImage, monitor: Rectangle, bounds: Rectangle) {
  const scaleFactor = Math.max(...image.getScaleFactors());
  // NativeImage.crop 接受逻辑坐标。先取最高分辨率的位图，避免 Retina 区域被缩小两次。
  if (scaleFactor !== 1) {
    const logical = image.getSize(scaleFactor);
    const width = Math.round(logical.width * scaleFactor), height = Math.round(logical.height * scaleFactor);
    const pixels = image.toBitmap({ scaleFactor });
    image = pixels.length === width * height * 4
      ? nativeImage.createFromBitmap(pixels, { width, height })
      : nativeImage.createFromBuffer(image.toPNG({ scaleFactor }));
  }
  const rect = project(bounds, monitor, { x: 0, y: 0, ...image.getSize() });
  if (!rect) throw Error('截图区域已失效，请重新获取全屏截图。');
  return image.crop(rect);
}

function inputBounds(display: Display) {
  return process.platform === 'win32'
    ? windowsMonitorBounds(screen.dipToScreenRect(null, display.bounds))
    : display.bounds;
}

function position(frame: Frame, x: unknown, y: unknown) {
  const { width, height, bounds } = frame;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= width ||
      typeof y !== 'number' || !Number.isInteger(y) || y < 0 || y >= height) {
    throw Error('坐标超出截图范围，请按最新截图的像素尺寸定位。');
  }
  // 按截图像素中心反算到截图时的系统矩形。两轴分别使用实图尺寸，避免取整误差累积。
  return {
    x: bounds.x + Math.floor((x + 0.5) * bounds.width / width),
    y: bounds.y + Math.floor((y + 0.5) * bounds.height / height),
  };
}

function inputFor(frame: Frame, name: string, args: Args): DesktopInput {
  const { action, keys, text, duration_ms: ms, modifiers, button = 'left' } = args;
  if (ms !== undefined && (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > maxDurationMs)) {
    throw Error(`时长须为 0 至 ${maxDurationMs} 之间的整数毫秒。`);
  }
  const duration = ms === undefined ? {} : { durationMs: ms };
  if (name === 'computer_keyboard') {
    if (typeof text === 'string' && text && keys === undefined && ms === undefined && (!action || action === 'type')) {
      return { type: 'type', text };
    }
    if (text === undefined && Array.isArray(keys) && keys.length) {
      if (action === undefined || action === 'press') return { type: 'key', keys, ...duration };
      if (ms === undefined && (action === 'down' || action === 'up')) {
        return { type: action === 'down' ? 'key_down' : 'key_up', keys };
      }
    }
    throw Error('文本和按键只能选择一项，按键时长仅适用于 press。');
  }
  if (name !== 'computer_mouse') throw Error('不支持的桌面工具。');
  if (modifiers !== undefined && !Array.isArray(modifiers)) throw Error('请使用修饰键数组。');
  const start = position(frame, args.x, args.y);
  const mouse = modifiers === undefined ? start : { ...start, modifiers };
  if (action === 'down' || action === 'up') {
    if (ms !== undefined || (button !== 'left' && button !== 'middle' && button !== 'right')) {
      throw Error('按下和松开须指定有效鼠标键，不设置时长。');
    }
    return { type: action, ...mouse, button };
  }
  if (action === 'drag') {
    const end = position(frame, args.end_x, args.end_y);
    return { type: action, ...mouse, ...duration, endX: end.x, endY: end.y };
  }
  if (action === 'scroll' && typeof args.delta === 'number') {
    if (args.axis !== undefined && args.axis !== 'horizontal' && args.axis !== 'vertical') throw Error('请选择滚动方向。');
    return { type: action, ...mouse, delta: args.delta, horizontal: args.axis === 'horizontal' };
  }
  if (action === 'move' || action === 'click' || action === 'double_click' || action === 'right_click' || action === 'middle_click') {
    return { type: action, ...mouse, ...duration };
  }
  throw Error('鼠标操作或参数无效。');
}

function ok(message: string, data?: Record<string, unknown>): ToolResult {
  return { success: true, code: 'OK', message, data };
}

export class ComputerUse {
  readonly maxDurationMs = maxDurationMs;
  private readonly windows = new DesktopWindows();
  private readonly input = new DesktopInputSession();
  private frame?: Frame;
  private observation?: { text: string; url: string };
  private registered?: boolean;
  private watch?: ReturnType<typeof setInterval>;
  private holdTimeout?: ReturnType<typeof setTimeout>;
  private holdExpired = false;

  constructor(private readonly signal: AbortSignal, private readonly stop: (reason?: string) => void,
    private readonly onStart: (shortcut: boolean) => void,
    private readonly readHost?: () => Promise<DesktopHost | undefined>) {}

  private checkFocus(frame: Frame) {
    if (!frame.focus || this.windows.activeId() !== frame.focus) {
      this.frame = undefined;
      throw Error('前台窗口已变化或无法识别，请核对窗口并重新截图。');
    }
  }

  private currentFrame() {
    if (this.holdExpired) throw Error('按住超时，已自动松开键鼠。请重新截图确认当前状态。');
    const frame = this.frame;
    const display = screen.getAllDisplays().find(d => d.id === frame?.display.id);
    if (!frame || !display || display.scaleFactor !== frame.display.scaleFactor || display.rotation !== frame.display.rotation ||
        !sameRect(display.bounds, frame.display.bounds) || !sameRect(inputBounds(display), frame.monitor)) {
      this.frame = undefined;
      throw Error('请先获取当前显示器的截图，确认操作位置。');
    }
    return frame;
  }

  private async checkedHost(frame: Frame) {
    const host = await this.readHost?.();
    this.signal.throwIfAborted();
    this.checkFocus(frame);
    if (host?.focused !== frame.host?.focused || !sameRect(host?.window, frame.host?.window) ||
        !sameRect(host?.panel, frame.host?.panel) || !sameRect(host?.collapse, frame.host?.collapse)) {
      this.frame = undefined;
      throw Error('主窗口或助手面板位置已变化，请重新截图。');
    }
    return host;
  }

  private async capture({ display_id, delay_ms = 0, region }: Args): Promise<ToolResult> {
    if (typeof delay_ms !== 'number' || !Number.isInteger(delay_ms) || delay_ms < 0 || delay_ms > 10000) {
      throw Error('截图等待时间应为 0 到 10000 毫秒。');
    }
    if (delay_ms) await delay(delay_ms, undefined, { signal: this.signal });
    const heldFrame = this.input.holding ? this.frame : undefined;
    const previous = region === undefined ? undefined : this.currentFrame();
    this.frame = undefined;
    if (previous && display_id !== undefined && display_id !== String(previous.display.id)) {
      throw Error('局部截图只能使用上一张截图所在的显示器。');
    }
    const displays = screen.getAllDisplays();
    const display = previous?.display ?? (display_id === undefined ? screen.getPrimaryDisplay()
      : displays.find(d => String(d.id) === display_id));
    if (!display) throw Error('找不到指定显示器，请重新查看主显示器。');
    const monitor = previous?.monitor ?? inputBounds(display);
    const bounds = previous ? selectedBounds(previous, region) : monitor;
    const density = process.platform === 'darwin' ? display.scaleFactor : 1;
    const size = screenshotSize(bounds, density);
    const thumbnailSize = previous
      ? { width: Math.round(monitor.width * density), height: Math.round(monitor.height * density) } : size;
    const host = previous ? await this.checkedHost(previous) : this.readHost ? await this.readHost() : undefined;
    this.signal.throwIfAborted();
    const focus = this.windows.activeId();
    if (heldFrame && focus !== heldFrame.focus) this.release();
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
    this.signal.throwIfAborted();
    if (heldFrame && this.holdExpired) throw Error('截图期间按住超时，已自动松开键鼠。请重新截图。');
    if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
      throw Error('请在 macOS「系统设置 → 隐私与安全性」中允许 Delepi 录制屏幕。');
    }
    const source = sources.find(item => item.display_id === String(display.id)) ??
      (displays.length === 1 && sources.length === 1 && !sources[0].display_id ? sources[0] : undefined);
    if (!source || source.thumbnail.isEmpty()) throw Error('无法获取该显示器的画面，请检查屏幕录制权限。');
    const active = this.windows.active();
    if (active?.id !== focus) throw Error('截图过程中前台窗口已改变，请重新截图。');
    let image = previous ? cropNative(source.thumbnail, monitor, bounds) : source.thumbnail;
    image = image.resize(size);
    const factors = image.getScaleFactors();
    if (!factors.includes(1)) {
      image = nativeImage.createFromBuffer(image.toPNG({ scaleFactor: factors[0] })).resize(size);
    }
    const { width, height } = image.getSize();
    const jpeg = image.toJPEG(86);
    if (!jpeg.length) throw Error('无法读取桌面截图。');
    const canvas = { x: 0, y: 0, width, height };
    const main = host && {
      ...this.mainWindow(host),
      bounds: project(host.window, bounds, canvas), assistant_panel: project(host.panel, bounds, canvas),
      ...(host.focused && host.collapse && { assistant_collapse_button: project(host.collapse, bounds, canvas) }),
      ...(host.focused && host.stop && { assistant_stop_button: project(host.stop, bounds, canvas) }),
    };
    const origin = previous ? '【局部截图】以本图左上角为原点，不加裁切偏移。' : '【桌面观察】';
    this.observation = { text: `${origin}本图 ${width} × ${height} 像素。左上角 (0, 0)，中心 (${Math.floor(width / 2)}, ${Math.floor(height / 2)})，右下角 (${width - 1}, ${height - 1})。`,
      url: buildDataUrl(jpeg, 'image/jpeg') };
    this.holdExpired = false;
    this.frame = { display, monitor, bounds, width, height, focus, host };
    return ok(previous ? '已获取局部截图' : '已获取桌面截图', {
      width, height, display_id: String(display.id), active_window: active, main_window: main,
      displays: displays.map(d => ({ id: String(d.id), label: d.label })),
    });
  }

  private mainWindow(host?: DesktopHost) {
    return host && {
      id: this.windows.hostId(host.handle), title: host.title, focused: host.focused,
      assistant_focused: host.focused && host.panelFocused,
    };
  }

  private async windowAction({ action, window_id }: Args) {
    if (action === 'activate') {
      if (typeof window_id !== 'string' || !window_id) throw Error('请指定要激活的窗口标识。');
      this.pause();
      const active = await this.windows.activate(window_id, this.signal);
      // activate 在返回前已核对系统前台窗口，模型可直接据此判定切换结果。
      return ok('已激活窗口。', { active_window: { ...active, focused: true } });
    }
    if (action !== 'list' && action !== 'active') throw Error('窗口操作无效。');
    const host = await this.readHost?.();
    this.signal.throwIfAborted();
    const windows = action === 'list' ? this.windows.list() : undefined;
    const active = this.windows.active();
    return ok('已获取窗口信息', { main_window: this.mainWindow(host), active_window: active, windows });
  }

  private cursor() {
    const point = cursorPosition();
    const display = screen.getAllDisplays().find(d => {
      const b = inputBounds(d);
      return point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height;
    });
    const frame = this.frame && this.currentFrame();
    const data = { display_id: display && String(display.id), system_position: point };
    if (frame && frame.display.id === display?.id) {
      const { bounds } = frame;
      const x = Math.floor((point.x - bounds.x) * frame.width / bounds.width);
      const y = Math.floor((point.y - bounds.y) * frame.height / bounds.height);
      if (x >= 0 && x < frame.width && y >= 0 && y < frame.height) return ok('已定位鼠标', { ...data, x, y });
    }
    return ok(frame ? '鼠标不在当前截图内' : '已获取鼠标的系统坐标', data);
  }

  private async run(name: string, args: Args) {
    if (this.observation) throw Error('请先查看本轮返回的截图，再决定下一步操作。');
    if (name === 'computer_screenshot') return this.capture(args);
    if (name === 'computer_window') return this.windowAction(args);
    if (name === 'computer_mouse' && args.action === 'position') return this.cursor();
    if (name === 'computer_keyboard' && args.action === 'clipboard_read') {
      if (args.keys !== undefined || args.text !== undefined) throw Error('读取剪贴板时无需提供输入内容。');
      return ok('已读取剪贴板文本', { text: clipboard.readText() });
    }
    if (name === 'computer_keyboard' && args.action === 'clipboard_write') {
      if (args.keys !== undefined || typeof args.text !== 'string' || !args.text) throw Error('请提供要写入剪贴板的文本。');
      clipboard.writeText(args.text);
      return ok('已写入剪贴板');
    }
    const frame = this.currentFrame();
    const action = inputFor(frame, name, args);
    const host = await this.checkedHost(frame);
    if (frame !== this.frame) throw Error('操作已中断，请重新截图。');
    // 只识别助手自身的停止按钮。用户点击、其他窗口和主界面的任务控制不受影响。
    const stop = host?.focused && host.stop;
    if (stop && (action.type === 'click' || action.type === 'double_click' || action.type === 'drag' ||
        (action.type === 'down' && action.button === 'left')) &&
        action.x >= stop.x && action.x < stop.x + stop.width && action.y >= stop.y && action.y < stop.y + stop.height) {
      throw Error('该位置是智能助手本轮的停止按钮，未发送鼠标输入。');
    }
    if ('keys' in action || action.type === 'type') {
      if (host?.focused && host.panelFocused !== frame.host?.panelFocused) {
        throw Error('输入焦点已改变，请重新截图确认输入位置。');
      }
    }
    await this.input.perform(action, this.signal, () => this.checkFocus(frame));
    return ok('键鼠输入已发送');
  }

  async execute(name: string, args: Args): Promise<ToolResult> {
    this.signal.throwIfAborted();
    if (this.registered === undefined) {
      this.registered = globalShortcut.register(stopShortcut, this.stop);
      this.signal.addEventListener('abort', this.close, { once: true });
      powerMonitor.on('lock-screen', this.interrupt);
      powerMonitor.on('suspend', this.interrupt);
      process.once('exit', this.onExit);
      this.onStart(this.registered);
      this.signal.throwIfAborted();
    }
    try {
      const result = await this.run(name, args);
      this.signal.throwIfAborted();
      return result;
    } catch (error) {
      this.release();
      throw error;
    } finally {
      if (!this.input.holding || !this.frame) this.unwatch();
      else if (!this.watch) {
        // 从首次未配对的按下开始计时。后续截图、移动或追加按键均不续期。
        this.holdTimeout = setTimeout(() => {
          this.pause();
          this.holdExpired = true;
        }, maxHoldMs);
        const frame = this.frame;
        this.watch = setInterval(() => {
          try { this.checkFocus(frame); }
          catch { this.pause(); }
        }, 150);
      }
    }
  }

  private unwatch() {
    clearInterval(this.watch);
    clearTimeout(this.holdTimeout);
    this.watch = undefined;
    this.holdTimeout = undefined;
  }

  private readonly interrupt = () => this.stop('系统已锁屏或休眠，已停止桌面操作。');
  private readonly onExit = () => this.input.releaseAll();

  cancelHeldInput() {
    if (this.input.holding) this.pause();
  }

  private release() {
    this.unwatch();
    this.input.releaseAll();
  }

  pause() {
    this.release();
    this.frame = undefined;
    this.observation = undefined;
  }

  takeObservation() {
    const shot = this.observation;
    this.observation = undefined;
    if (shot) return { role: 'user', content: [
      { type: 'text', text: shot.text }, { type: 'image_url', image_url: { url: shot.url } },
    ] };
  }

  close = () => {
    this.pause();
    if (this.registered !== undefined) {
      this.signal.removeEventListener('abort', this.close);
      powerMonitor.off('lock-screen', this.interrupt);
      powerMonitor.off('suspend', this.interrupt);
      process.off('exit', this.onExit);
      if (this.registered) globalShortcut.unregister(stopShortcut);
      this.registered = undefined;
    }
    this.windows.close();
  };
}
