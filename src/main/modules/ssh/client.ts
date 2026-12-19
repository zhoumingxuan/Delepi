import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import path from 'node:path';
import { Client, type ServerHostKeyAlgorithm, type SFTPWrapper } from 'ssh2';
import { projectSsh, sshTarget, type SshCheck, type SshStatus, type SshTarget } from '../../../shared/project-ssh';
import { loginCredentials, SshError } from './credentials';
export { SshError } from './credentials';

// OpenSSH 默认端口使用主机名，其他端口使用 [host]:port。兼容 HashKnownHosts。
function matchesHost(entry: string, host: string): boolean {
  if (!entry.startsWith('|1|')) return entry.toLowerCase() === host;
  const [, , salt, digest] = entry.split('|');
  return !!salt && !!digest &&
    createHmac('sha1', Buffer.from(salt, 'base64')).update(host).digest('base64') === digest;
}

async function knownHosts(directory: string, target: SshTarget) {
  const host = target.host.toLowerCase();
  const address = target.port === 22 ? host : '[' + host + ']:' + target.port;
  const text = await readFile(path.join(directory, 'known_hosts'), 'utf8').catch(() => '');
  const keys = new Set<string>();
  const revoked = new Set<string>();
  const algorithms = new Set<ServerHostKeyAlgorithm>();
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
    const [names, type, key] = fields;
    if (!key || names.startsWith('#')) continue;
    if (marker === '@revoked') {
      revoked.add(key);
      continue;
    }
    if (marker || !names.split(',').some(name => matchesHost(name, address))) continue;
    if (type === 'ssh-rsa') {
      algorithms.add('rsa-sha2-512');
      algorithms.add('rsa-sha2-256');
    } else if (/^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521))$/.test(type)) {
      algorithms.add(type as ServerHostKeyAlgorithm);
    } else continue;
    keys.add(key);
  }

  return {
    algorithms: keys.size ? { serverHostKey: [...algorithms] } : undefined,
    unknown: !keys.size && !target.fingerprint,
    verify: (key: Buffer) => {
      const encoded = key.toString('base64');
      return !revoked.has(encoded) && (!keys.size || keys.has(encoded)) &&
        (!target.fingerprint || target.fingerprint === fingerprint(key));
    },
  };
}

const fingerprint = (key: Buffer) => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
class UnknownHost extends SshError {
  constructor(readonly fingerprint: string) { super('unknown'); }
}

export async function connectSsh(input: SshTarget, signal: AbortSignal, disconnected: () => void, draft?: unknown): Promise<Client> {
  const target = sshTarget(input);
  if (!target || (target.host.includes(':') && isIP(target.host) !== 6)) throw new SshError('invalid');
  signal.throwIfAborted();
  const directory = path.join(homedir(), '.ssh');
  const known = await knownHosts(directory, target);
  const credentials = await loginCredentials(target, draft);
  const auth = credentials.type === 'password' ? { password: credentials.password }
    : { privateKey: credentials.privateKey, passphrase: credentials.passphrase };
  signal.throwIfAborted();

  const client = new Client();
  const abort = () => client.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await new Promise<Client>((resolve, reject) => {
      let mismatch = false;
      client.on('error', (error: Error & { level?: string }) => {
        const status = mismatch ? 'changed' : error.level === 'client-authentication' ? 'auth'
          : error.level === 'client-timeout' ? 'timeout' : 'failed';
        reject(new SshError(status));
        client.destroy();
      });
      client.once('timeout', () => { reject(new SshError('timeout')); client.destroy(); });
      client.once('close', () => { disconnected(); reject(new SshError('failed')); });
      client.once('ready', () => resolve(client));
      client.connect({
        host: target.host, port: target.port, username: target.username, ...auth, algorithms: known.algorithms,
        authHandler: credentials.type === 'password' ? ['password'] : ['publickey'],
        hostVerifier: (key: Buffer) => {
          mismatch = !known.verify(key);
          if (!mismatch && known.unknown) {
            reject(new UnknownHost(fingerprint(key)));
            return false;
          }
          return !mismatch;
        },
        readyTimeout: 15000, keepaliveInterval: 15000, keepaliveCountMax: 3,
      });
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// 只保留选中项目的连接。切换时让在途读写自然完成，后续操作不再借用旧连接。
class ProjectConnection {
  private pending?: Promise<Client>;
  private readonly controller = new AbortController();
  private users = 0;
  constructor(readonly target: SshTarget, private readonly draft?: unknown) {}

  ready() {
    if (!this.pending) {
      const clear = () => { if (this.pending === pending) this.pending = undefined; };
      const pending = connectSsh(this.target, this.controller.signal, clear, this.draft);
      this.pending = pending;
      pending.catch(clear);
    }
    return this.pending;
  }

  release() {
    if (this.users || Array.from(selections.values()).includes(this)) return;
    this.controller.abort();
    this.pending?.then(client => client.end(), () => {});
  }

  run<T>(run: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal) {
    return this.use(client => openChannel(client, run, signal), signal);
  }

  async use<T>(run: (client: Client) => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.users++;
    let cancel: (() => void) | undefined;
    try {
      const pending = this.ready();
      const client = signal ? await Promise.race([pending, new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      })]) : await pending;
      if (cancel) signal?.removeEventListener('abort', cancel);
      signal?.throwIfAborted();
      return await run(client);
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
      this.users--;
      this.release();
    }
  }
}

// 每个窗口持有自己的项目选择，同一身份共享连接，最后一位使用者释放时才断开。
const selections = new Map<number, ProjectConnection>();
function findSelected(target: SshTarget) {
  return Array.from(selections.values()).find(({ target: active }) =>
    active.host === target.host && active.port === target.port && active.username === target.username &&
    active.authId === target.authId && active.authType === target.authType && active.fingerprint === target.fingerprint);
}

export function selectProjectSsh(input?: unknown, owner = 0) {
  const target = projectSsh(input);
  const previous = selections.get(owner);
  const next = target && (findSelected(target) ?? new ProjectConnection(target));
  if (previous === next) return;
  if (next) selections.set(owner, next);
  else selections.delete(owner);
  previous?.release();
  next?.ready().catch(() => {});
}

export function remotePath(home: string, directory: string, file = '.') {
  const expand = (value: string) => value === '~' || value.startsWith('~/') ? home + value.slice(1) : value;
  return path.posix.resolve(home, expand(directory), expand(file));
}

// 绝对路径与主目录无关。仅在需要展开 ~ 时询问服务器，路径边界仍以 realpath 为准。
export async function projectDirectoryPath(sftp: SFTPWrapper, directory: string) {
  if (path.posix.isAbsolute(directory)) return path.posix.resolve(directory);
  return remotePath(await promisify(sftp.realpath.bind(sftp))('.'), directory);
}

export async function canonicalProjectRoot(sftp: SFTPWrapper, directory: string) {
  const realpath = promisify(sftp.realpath.bind(sftp));
  if (directory === '~' || directory === '~/') return realpath('.');
  return realpath(await projectDirectoryPath(sftp, directory));
}

export async function checkProjectSsh(input: unknown, draft?: unknown): Promise<SshCheck> {
  const target = projectSsh(input);
  if (!target) return 'invalid';
  try {
    return await new ProjectConnection(target, draft).run(async (sftp): Promise<SshStatus> => {
      const folder = await projectDirectoryPath(sftp, target.directory);
      try {
        const dir = await promisify(sftp.opendir.bind(sftp))(folder);
        await promisify(sftp.close.bind(sftp))(dir);
        return 'connected';
      } catch {
        return 'directory';
      }
    });
  } catch (error) {
    if (error instanceof UnknownHost) return { fingerprint: error.fingerprint };
    return error instanceof SshError ? error.status : 'failed';
  }
}

export function withProjectSftp<T>(
  target: SshTarget, run: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const connection = findSelected(target) ?? new ProjectConnection(target);
  return connection.run(run, signal);
}

export function withProjectClient<T>(target: SshTarget, run: (client: Client) => Promise<T>) {
  const connection = findSelected(target) ?? new ProjectConnection(target);
  return connection.use(run);
}

// 每次操作独占 SFTP 通道，取消一个任务不关闭其它通道。
async function openChannel<T>(client: Client, run: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal) {
  let channel: SFTPWrapper | undefined;
  let done = false;
  let rejectRequest: (reason: unknown) => void;
  const closed = () => rejectRequest(new SshError('failed'));
  const abort = () => rejectRequest(signal?.reason);
  try {
    return await new Promise<T>((resolve, reject) => {
      rejectRequest = reject;
      client.once('close', closed);
      signal?.addEventListener('abort', abort, { once: true });
      client.sftp((error, sftp) => {
        if (error) return reject(new SshError('sftp'));
        sftp.on('error', reject);
        if (done) return sftp.end();
        channel = sftp;
        sftp.once('close', closed);
        run(sftp).then(resolve, reject);
      });
    });
  } finally {
    done = true;
    signal?.removeEventListener('abort', abort);
    client.off('close', closed);
    channel?.end();
  }
}
