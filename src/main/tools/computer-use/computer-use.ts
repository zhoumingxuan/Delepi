import { setTimeout as delay } from 'node:timers/promises';
import { clipboard, desktopCapturer, globalShortcut, nativeImage, powerMonitor, screen, systemPreferences,
  type Display, type NativeImage, type Rectangle, type Size } from 'electron';
import { buildDataUrl } from '../../utils/model-image';
import { IMAGE_PIXEL_SIZE } from '../../modules/llm/constants';
import type { ToolResult } from '../result';
import { cursorPosition, DesktopInputSession, windowsMonitorBounds, type DesktopInput } from './desktop-input';
import { DesktopWindows } from './desktop-windows';

type Args = Record<string, unknown>;
export type DesktopHost = {
  handle: Buffer; title: string; focused: boolean; window?: Rectangle; panel?: Rectangle; collapse?: Rectangle; stop?: Rectangle; panelFocused: boolean;
};
type Frame = {
  display: Display; monitor: Rectangle; focus?: string; host?: DesktopHost;
  windowBounds?: Rectangle;
  // 原始全屏位图尺寸及当前截图在位图中的像素区域。
  sourceSize: Size; region: Rectangle;
};
type CaptureSource = '桌面截图' | '鼠标回图' | '键盘回图' | { id: string; bounds: Rectangle };
const stopShortcut = 'CommandOrControl+Shift+F12';
const maxHoldMs = 5_000;
const maxDurationMs = 10_000;
const focusRetryMs = 40;

function sameRect(a?: Rectangle, b?: Rectangle) {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

// 选区只裁切可见范围，坐标原点始终是所选屏幕左上角。
function project(rect: Rectangle | undefined, { monitor, sourceSize, region }: Pick<Frame, 'monitor' | 'sourceSize' | 'region'>): Rectangle | undefined {
  if (!rect) return;
  const left = rect.x - monitor.x, top = rect.y - monitor.y;
  const x = Math.max(region.x, Math.floor(left * sourceSize.width / monitor.width));
  const y = Math.max(region.y, Math.floor(top * sourceSize.height / monitor.height));
  const right = Math.min(region.x + region.width, Math.ceil((left + rect.width) * sourceSize.width / monitor.width));
  const bottom = Math.min(region.y + region.height, Math.ceil((top + rect.height) * sourceSize.height / monitor.height));
  if (right > x && bottom > y) return { x, y, width: right - x, height: bottom - y };
}

function axisMarks(start: number, length: number) {
  return [start, start + Math.floor(length / 4), start + Math.floor(length / 2),
    start + Math.floor(3 * length / 4), start + length - 1].join('、');
}

function inRegion(region: Rectangle, x: number, y: number) {
  return x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height;
}

function screenRegion(value: unknown, displayId: number): Rectangle {
  const rect = value as Rectangle;
  for (const field of ['x', 'y', 'width', 'height'] as const) {
    const min = field === 'x' || field === 'y' ? 0 : 1;
    if (!Number.isSafeInteger(rect?.[field]) || rect[field] < min) {
      throw Error(`截图参数 region.${field} 须为${min ? '正整数' : '非负整数'}。请指定 display_id="${displayId}" 重试。`);
    }
  }
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

function checkScreenRegion(rect: Rectangle, size: Size, displayId: number) {
  const right = rect.x + rect.width, bottom = rect.y + rect.height;
  const reasons = [];
  if (right > size.width) reasons.push(`x + width = ${right}，超过全屏图宽 ${size.width}`);
  if (bottom > size.height) reasons.push(`y + height = ${bottom}，超过全屏图高 ${size.height}`);
  if (reasons.length) throw Error(`截图区域越界，${reasons.join('，')}。请指定 display_id="${displayId}" 并调整选区。`);
}

function nativePixels(image: NativeImage) {
  const scaleFactor = Math.max(...image.getScaleFactors());
  if (scaleFactor === 1) return image;
  // 将最高分辨率图层按原始像素取出，使裁切和 JPEG 编码使用同一张位图。
  const logical = image.getSize(scaleFactor);
  const width = Math.round(logical.width * scaleFactor), height = Math.round(logical.height * scaleFactor);
  const pixels = image.toBitmap({ scaleFactor });
  return pixels.length === width * height * 4
    ? nativeImage.createFromBitmap(pixels, { width, height })
    : nativeImage.createFromBuffer(image.toPNG({ scaleFactor }));
}

function inputBounds(display: Display) {
  return process.platform === 'win32'
    ? windowsMonitorBounds(screen.dipToScreenRect(null, display.bounds))
    : display.bounds;
}

// 按系统桌面坐标比较可见面积。确定屏幕后再按实际位图尺寸换算裁切区域。
function windowDisplay(bounds: Rectangle) {
  let best: Display | undefined, area = 0;
  for (const display of screen.getAllDisplays()) {
    const monitor = inputBounds(display);
    const width = Math.min(bounds.x + bounds.width, monitor.x + monitor.width) - Math.max(bounds.x, monitor.x);
    const height = Math.min(bounds.y + bounds.height, monitor.y + monitor.height) - Math.max(bounds.y, monitor.y);
    if (width > 0 && height > 0 && width * height > area) {
      best = display;
      area = width * height;
    }
  }
  if (!best) throw Error('目标窗口不在可见屏幕内。');
  return best;
}

function captureSize(display: Display, monitor: Rectangle) {
  const density = process.platform === 'darwin' ? display.scaleFactor : 1;
  return { width: Math.round(monitor.width * density), height: Math.round(monitor.height * density) };
}

function screenshotDelay(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10000) {
    throw Error('截图等待时间应为 0 到 10000 毫秒。');
  }
  return value;
}

function position(frame: Frame, x: unknown, y: unknown) {
  const { monitor, sourceSize, region } = frame;
  if (typeof x !== 'number' || !Number.isInteger(x) || typeof y !== 'number' || !Number.isInteger(y) || !inRegion(region, x, y)) {
    throw Error(`坐标超出截图范围。请使用屏幕整数像素坐标，x 为 ${region.x} 至 ${region.x + region.width - 1}，y 为 ${region.y} 至 ${region.y + region.height - 1}。`);
  }
  // 从屏幕位图像素中心映射到系统桌面，裁切偏移已包含在坐标中。
  return {
    x: monitor.x + Math.floor((x + 0.5) * monitor.width / sourceSize.width),
    y: monitor.y + Math.floor((y + 0.5) * monitor.height / sourceSize.height),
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
  private observation?: { text: string; url: string; size: Size };
  private capturing = false;
  private registered?: boolean;
  private watch?: ReturnType<typeof setInterval>;
  private holdTimeout?: ReturnType<typeof setTimeout>;
  private holdExpired = false;

  constructor(private readonly signal: AbortSignal, private readonly stop: (reason?: string) => void,
    private readonly onStart: (shortcut: boolean) => void,
    private readonly readHost?: () => Promise<DesktopHost | undefined>) {}

  // 切窗时系统可能短暂返回空标识。只复查空值，不等待其他窗口自行切回。
  private async foregroundId() {
    const id = this.windows.activeId();
    if (id || this.input.holding) return id;
    await delay(focusRetryMs, undefined, { signal: this.signal });
    return this.windows.activeId();
  }

  private checkFocus(frame: Frame, id: string | undefined, inProgress = false) {
    if (id && id === frame.focus) return;
    this.frame = undefined;
    const reason = id ? `前台窗口已切换至 ${id}` : '无法识别前台窗口';
    if (inProgress) throw Error(`${reason}，操作中断，输入可能已部分生效。请先核实结果。`);
    throw Error(`${reason}，本次输入未发送。若目标仍为 ${frame.focus}，请先激活该窗口，再截图定位。`);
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
    this.checkFocus(frame, await this.foregroundId());
    if (frame.windowBounds && frame.focus && !sameRect(this.windows.bounds(frame.focus), frame.windowBounds)) {
      this.frame = undefined;
      throw Error('窗口位置或大小已变化，输入未发送。请重新截图定位。');
    }
    if (host?.focused !== frame.host?.focused || !sameRect(host?.window, frame.host?.window) ||
        !sameRect(host?.panel, frame.host?.panel) || !sameRect(host?.collapse, frame.host?.collapse)) {
      this.frame = undefined;
      throw Error('主窗口或助手面板位置已变化，请重新截图。');
    }
    return host;
  }

  private async capture(args: Args, source: CaptureSource = '桌面截图'): Promise<ToolResult> {
    if (!Object.keys(args).length) {
      const primaryId = screen.getPrimaryDisplay().id;
      return ok('已获取显示器列表', {
        displays: screen.getAllDisplays().map(display => ({
          display_id: String(display.id), label: display.label, is_primary: display.id === primaryId,
          system_bounds: inputBounds(display), scale_factor: display.scaleFactor,
        })),
      });
    }
    if (this.observation || this.capturing) throw Error('本轮已请求截图，下一张请在收到本图后截取。');
    this.capturing = true;
    try {
      return await this.captureImage(args, source);
    } finally {
      this.capturing = false;
    }
  }

  private async captureImage({ display_id, delay_ms = 0, region }: Args, origin: CaptureSource): Promise<ToolResult> {
    if (display_id === undefined) throw Error('请为截图指定目标屏幕的 display_id。');
    const wait = screenshotDelay(delay_ms);
    if (wait) await delay(wait, undefined, { signal: this.signal });
    const displays = screen.getAllDisplays();
    const heldFrame = this.input.holding ? this.frame : undefined;
    const display = displays.find(d => String(d.id) === display_id);
    this.frame = undefined;
    if (!display) throw Error('找不到指定显示器。请重新获取屏幕列表及布局，不填任何参数。');
    const monitor = inputBounds(display);
    const target = typeof origin === 'object' ? origin : undefined;
    let crop = region === undefined ? undefined : screenRegion(region, display.id);
    const thumbnailSize = captureSize(display, monitor);
    const host = this.readHost ? await this.readHost() : undefined;
    this.signal.throwIfAborted();
    const focus = await this.foregroundId();
    if (target && focus !== target.id) throw Error('目标窗口已失去焦点。');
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
    let active = this.windows.active();
    if (focus && !active && !heldFrame) {
      await delay(focusRetryMs, undefined, { signal: this.signal });
      active = this.windows.active();
    }
    if (active?.id !== focus) throw Error('截图过程中前台窗口已改变，请重新截图。');
    const full = nativePixels(source.thumbnail);
    const sourceSize = full.getSize();
    if (target) {
      if (!sameRect(this.windows.bounds(target.id), target.bounds)) throw Error('截图期间窗口位置或大小已变化。');
      crop = project(target.bounds, { monitor, sourceSize, region: { x: 0, y: 0, ...sourceSize } });
      if (!crop) throw Error('目标窗口不在当前屏幕内。');
    }
    if (crop) checkScreenRegion(crop, sourceSize, display.id);
    const image = crop ? full.crop(crop) : full;
    const { width, height } = image.getSize();
    const jpeg = image.toJPEG(86);
    if (!jpeg.length) throw Error('无法读取桌面截图。');
    const frame: Frame = { display, monitor, sourceSize, region: crop ?? { x: 0, y: 0, width, height }, focus, host, windowBounds: target?.bounds };
    const main = host && {
      ...this.mainWindow(host),
      bounds: project(host.window, frame), assistant_panel: project(host.panel, frame),
      ...(host.focused && host.collapse && { assistant_collapse_button: project(host.collapse, frame) }),
      ...(host.focused && host.stop && { assistant_stop_button: project(host.stop, frame) }),
    };
    const label = typeof origin === 'string' ? origin : '窗口回图';
    const status = !focus ? '【仅供查看】未识别到前台窗口，键鼠操作前须重新截图。'
      : target ? `window_id="${target.id}"。`
      : origin === '桌面截图' ? '' : '输入已发送，以下为操作后的最新画面。';
    const { x, y } = frame.region;
    this.observation = {
      text: `【${label}】display_id="${display.id}"。${status}
【判读依据】当前画面已在上下文中，直接判读。${focus ? '目标可见时依据本图定位，禁止重复截图。' : ''}
【处理边界】即使已知文件路径，也不得用磁盘文件代替屏幕实况，禁止转存或调用工具复查本图。
【屏幕坐标】本图 ${width} × ${height} 像素，左上角 (${x}, ${y})。鼠标使用屏幕绝对坐标。
【四等分定位】x 从左到右为 ${axisMarks(x, width)}，y 从上到下为 ${axisMarks(y, height)}。`,
      url: buildDataUrl(jpeg, 'image/jpeg'),
      size: { width, height },
    };
    this.holdExpired = false;
    this.frame = focus ? frame : undefined;
    return ok(crop ? '已获取局部截图' : '已获取桌面截图', {
      width, height, display_id: String(display.id), active_window: active, main_window: main,
      ...(crop && { full_screen_size: sourceSize, screen_coordinates: { x: [x, x + width - 1], y: [y, y + height - 1] } }),
    });
  }

  private mainWindow(host?: DesktopHost) {
    return host && {
      id: this.windows.hostId(host.handle), title: host.title, focused: host.focused,
      assistant_focused: host.focused && host.panelFocused,
    };
  }

  private async windowAction({ action, window_id, screenshot }: Args, allowScreenshot: boolean) {
    if (screenshot !== undefined && (typeof screenshot !== 'boolean' || (screenshot && action !== 'activate'))) {
      throw Error('仅激活窗口时可请求截图，screenshot 须为布尔值。');
    }
    if (action === 'activate') {
      if (typeof window_id !== 'string' || !window_id) throw Error('请指定要激活的窗口标识。');
      // 切换窗口使键鼠定位失效，已截取的画面仍须随本批结果返回。
      this.release();
      this.frame = undefined;
      const active = await this.windows.activate(window_id, this.signal);
      // activate 在返回前已核对系统前台窗口，模型可直接据此判定切换结果。
      const data = { active_window: { ...active, focused: true } };
      if (!screenshot || !allowScreenshot) return ok('已激活窗口。', data);
      try {
        const bounds = this.windows.bounds(active.id);
        if (!bounds) throw Error('无法获取窗口边界。');
        const display = windowDisplay(bounds);
        const shot = await this.capture({ display_id: String(display.id) }, { id: active.id, bounds });
        return ok('已激活窗口并获取截图。', { ...data, screenshot: shot.data });
      } catch (error) {
        this.signal.throwIfAborted();
        return ok(`已激活窗口，未能获取窗口截图。${error instanceof Error ? error.message : ''}`, data);
      }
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
      const { monitor, sourceSize, region } = frame;
      if (process.platform === 'darwin') {
        // Retina 的一个逻辑点可覆盖多个像素，选区边缘只取其中可见的像素。
        const visible = project({ ...point, width: 1, height: 1 }, frame);
        if (visible) return ok('已定位鼠标', { ...data, x: visible.x, y: visible.y });
      } else {
        const x = Math.floor((point.x - monitor.x + 0.5) * sourceSize.width / monitor.width);
        const y = Math.floor((point.y - monitor.y + 0.5) * sourceSize.height / monitor.height);
        if (inRegion(region, x, y)) return ok('已定位鼠标', { ...data, x, y });
      }
    }
    return ok(frame ? '鼠标不在当前截图内' : '已获取鼠标的系统坐标', data);
  }

  // 先校验截图范围，避免输入生效后才发现参数有误。
  private inputScreenshot(value: unknown, frame: Frame) {
    if (value === undefined) return;
    const args = value as Args;
    if (!args || typeof args.display_id !== 'string' || Object.keys(args).some(key => !['display_id', 'region', 'delay_ms'].includes(key))) {
      throw Error('screenshot 须指定 display_id，局部截图另填 region。输入未发送。');
    }
    const display = String(frame.display.id) === args.display_id ? frame.display :
      screen.getAllDisplays().find(d => String(d.id) === args.display_id);
    if (!display) throw Error('找不到指定的截图屏幕，输入未发送。');
    if (args.region !== undefined) {
      const crop = screenRegion(args.region, display.id);
      const size = display.id === frame.display.id ? frame.sourceSize : captureSize(display, inputBounds(display));
      checkScreenRegion(crop, size, display.id);
    }
    return { display_id: args.display_id, region: args.region, wait: screenshotDelay(args.delay_ms === undefined ? 120 : args.delay_ms) };
  }

  private async afterInput(args: { display_id: string; region: unknown; wait: number }, frame: Frame, switching: boolean, source: CaptureSource) {
    try {
      // 切窗快捷键返回时，系统可能仍在原窗口。不能把过渡画面当作新的输入依据。
      if (args.wait) await delay(args.wait, undefined, { signal: this.signal });
      if (this.currentFrame() !== frame) throw Error('原截图已失效。');
      const shot = await this.capture({ display_id: args.display_id, region: args.region }, source);
      if (switching && this.frame?.focus === frame.focus) {
        this.observation = undefined;
        throw Error('尚未确认切窗结果，请重新截图。');
      }
      return ok('键鼠输入已发送', { input_sent: true, screenshot: shot.data });
    } catch (error) {
      this.signal.throwIfAborted();
      this.frame = undefined;
      return ok(`输入已发送，未能获取操作后画面。${error instanceof Error ? error.message : ''}`);
    }
  }

  private async run(name: string, args: Args, allowScreenshot: boolean) {
    if (name === 'computer_screenshot') return this.capture(args);
    if (name === 'computer_window') return this.windowAction(args, allowScreenshot);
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
    if (this.observation) throw Error('请先查看本轮返回的截图，再决定下一步操作。');
    const frame = this.currentFrame();
    const action = inputFor(frame, name, args);
    const screenshot = this.inputScreenshot(args.screenshot, frame);
    if (args.window_id !== undefined) {
      if (typeof args.window_id !== 'string' || args.window_id !== frame.focus) {
        throw Error('窗口标识与截图中的前台窗口不符，输入未发送。请先切换至目标窗口并截图定位。');
      }
      if (!this.input.holding && this.windows.activeId() !== frame.focus) {
        await this.windows.activate(args.window_id, this.signal);
        this.currentFrame();
      }
    }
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
    const result = await this.input.perform(action, this.signal, inProgress =>
      this.checkFocus(frame, this.windows.activeId(), inProgress));
    if (screenshot && allowScreenshot && !this.input.holding) {
      return this.afterInput(screenshot, frame, result === 'recheck_focus', name === 'computer_mouse' ? '鼠标回图' : '键盘回图');
    }
    if (result === 'recheck_focus') {
      this.frame = undefined;
      return ok('按键已发送，原截图已失效。继续键鼠操作前，请重新截图确认焦点。');
    }
    // 点击、回车等动作本身就可能切窗，及时废弃旧定位，避免下一次输入才发现。
    if (!this.input.holding && action.type !== 'move' && action.type !== 'scroll' && action.type !== 'type'
      && await this.foregroundId() !== frame.focus) {
      this.frame = undefined;
      return ok('输入已发送，原截图已失效。继续键鼠操作前，请重新截图定位。');
    }
    return ok('键鼠输入已发送');
  }

  async execute(name: string, args: Args, allowScreenshot = true): Promise<ToolResult> {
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
      const result = await this.run(name, args, allowScreenshot);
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
          try { this.checkFocus(frame, this.windows.activeId()); }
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
      { type: 'text', text: shot.text },
      { type: 'image_url', image_url: { url: shot.url }, [IMAGE_PIXEL_SIZE]: shot.size },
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
