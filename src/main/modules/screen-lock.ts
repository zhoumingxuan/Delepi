import { app, type BrowserWindow } from 'electron';
import { pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, copyFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { screenLockChanged, screenLockChannel, type LockRequest } from '../../shared/screen-lock';

const derive = promisify(pbkdf2);
const hash = (value: string, salt: string) => derive(value, salt, 600_000, 32, 'sha256');

function read(file: string) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function matches(password: string, verifier: string) {
  const [salt, digest] = verifier.split(':');
  if (!/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{64}$/.test(digest)) throw Error('口令文件无效');
  return timingSafeEqual(await hash(password, salt), Buffer.from(digest, 'hex'));
}

export function createScreenLock(directory: string, credential: string) {
  const marker = path.join(directory, '.lock');
  const status = () => ({ locked: read(marker) !== null, enabled: read(credential) !== null });
  let busy = false;

  function lock() {
    if (busy || read(credential) === null) return;
    if (read(marker) === null) copyFileSync(credential, marker, constants.COPYFILE_EXCL);
    return status();
  }

  async function request(input: LockRequest) {
    if (input.action === 'status') return status();
    if (busy) return { error: '正在验证，请稍候' };
    busy = true;
    try {
      const locked = read(marker);
      if (input.action === 'unlock') {
        if (locked === null) return status();
        if (!await matches(input.password, locked)) return { error: '口令不正确，请重试' };
        unlinkSync(marker);
      } else if (input.action === 'configure') {
        if (locked !== null) return { error: '请先解锁' };
        const saved = read(credential);
        if (saved !== null && !await matches(input.current, saved)) return { error: '原口令不正确' };
        if (input.next === null) {
          if (saved !== null) unlinkSync(credential);
        } else {
          if (!input.next.trim()) return { error: '请输入锁屏口令' };
          const salt = randomBytes(16).toString('hex');
          const digest = await hash(input.next, salt);
          const temp = credential + '.tmp';
          writeFileSync(temp, salt + ':' + digest.toString('hex'), { mode: 0o600 });
          renameSync(temp, credential);
        }
      }
      return status();
    } finally { busy = false; }
  }
  return { request, lock };
}

let sharedScreen: ReturnType<typeof createScreenLock> | undefined;
const listeners = new Set<(state: { locked: boolean; enabled: boolean }) => void>();

export function registerScreenLock(window: BrowserWindow, onLock: (locked: boolean) => void) {
  const screen = sharedScreen ??= createScreenLock(
    app.isPackaged ? path.dirname(app.getPath('exe')) : process.cwd(),
    path.join(app.getPath('userData'), app.isPackaged ? 'screen-lock' : 'screen-lock-dev'),
  );
  const contents = window.webContents;
  const notify = (state: { locked: boolean; enabled: boolean }) => {
    if (contents.isDestroyed()) return;
    onLock(state.locked);
    contents.send(screenLockChanged, state);
  };
  listeners.add(notify);
  contents.ipc.handle(screenLockChannel, async (event, input: LockRequest) => {
    if (event.senderFrame !== contents.mainFrame) throw Error('无法操作锁屏');
    const state = await screen.request(input);
    if (!('error' in state)) {
      if (input.action === 'status') onLock(state.locked);
      else for (const listener of listeners) listener(state);
    }
    return state;
  });
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.shift || input.alt || input.meta ||
        input.code !== 'KeyL' || input.isAutoRepeat) return;
    try {
      const state = screen.lock();
      if (!state) return;
      event.preventDefault();
      for (const listener of listeners) listener(state);
    } catch {
      contents.send(screenLockChanged, { error: '锁屏失败，请检查程序目录的写入权限' });
    }
  });
  contents.once('destroyed', () => listeners.delete(notify));
}
