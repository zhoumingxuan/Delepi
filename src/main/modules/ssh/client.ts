import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import path from 'node:path';
import { Client, type ServerHostKeyAlgorithm, type SFTPWrapper } from 'ssh2';
import { PROJECT_REMOTE_TIMEOUT_MS, projectSsh, sshTarget, type ProjectSsh, type ProjectSshState, type SshCheck, type SshCredentials, type SshStatus, type SshTarget } from '../../../shared/project-ssh';
import { loginCredentials, SshError } from './credentials';
export { SshError } from './credentials';

const KEEPALIVE_INTERVAL_MS = 15_000;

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

export async function connectSsh(input: SshTarget, signal: AbortSignal, disconnected: () => void, login?: SshCredentials): Promise<Client> {
  const target = sshTarget(input);
  if (!target || (target.host.includes(':') && isIP(target.host) !== 6)) throw new SshError('invalid');
  signal.throwIfAborted();
  const directory = path.join(homedir(), '.ssh');
  const known = await knownHosts(directory, target);
  const credentials = login ?? await loginCredentials(target);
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
        readyTimeout: PROJECT_REMOTE_TIMEOUT_MS,
        keepaliveInterval: KEEPALIVE_INTERVAL_MS,
        keepaliveCountMax: Math.ceil(PROJECT_REMOTE_TIMEOUT_MS / KEEPALIVE_INTERVAL_MS),
      });
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

type Notify = (state: ProjectSshState, reason?: SshStatus) => void;
type SftpOperation<T> = (sftp: SFTPWrapper, beginWrite: () => void) => Promise<T>;

// 只有打开的项目持有常驻连接。测试连接和任务临时借用的连接不在后台重试。
class ProjectConnection {
  private pending?: Promise<Client>;
  private readonly controller = new AbortController();
  private retryTimer?: NodeJS.Timeout;
  private failure?: SshError;
  private state: ProjectSshState = 'connecting';
  private users = 0;
  private notify?: Notify;
  constructor(readonly target: ProjectSsh, private readonly login?: SshCredentials) {}

  open(notify: Notify, retry = false) {
    this.notify = notify;
    if (retry && this.failure) {
      clearTimeout(this.retryTimer);
      this.failure = undefined;
      this.state = 'connecting';
    }
    notify(this.state, this.failure?.status);
    if (!this.failure) void this.ready().catch(() => {});
  }

  private lost(attempt: Promise<Client>, error: unknown) {
    if (this.pending !== attempt || this.controller.signal.aborted) return;
    this.pending = undefined;
    if (!this.notify) {
      this.state = 'connecting';
      return;
    }
    this.failure = error instanceof SshError ? error : new SshError('failed');
    const retry = this.failure.status === 'failed' || this.failure.status === 'timeout';
    const next = retry ? 'retrying' : 'blocked';
    if (this.state !== next) this.notify(next, this.failure.status);
    this.state = next;
    if (retry) {
      this.retryTimer = setTimeout(() => {
        this.failure = undefined;
        void this.ready().catch(() => {});
      }, 10_000);
      this.retryTimer.unref();
    }
  }

  ready() {
    if (this.failure) return Promise.reject(this.failure);
    if (!this.pending) {
      const { signal } = this.controller;
      const pending: Promise<Client> = connectSsh(this.target, signal, () => {
        this.lost(pending, new SshError('failed'));
      }, this.login).then(client => {
        if (signal.aborted) client.destroy();
        signal.throwIfAborted();
        this.state = 'connected';
        this.notify?.('connected');
        return client;
      });
      this.pending = pending;
      pending.catch(error => this.lost(pending, error));
    }
    return this.pending;
  }

  destroy() {
    clearTimeout(this.retryTimer);
    this.controller.abort();
    this.pending?.then(client => client.destroy(), () => {});
    this.pending = undefined;
  }

  release() {
    if (this.notify || this.users || Array.from(selections.values()).includes(this)) return;
    temporary.delete(this);
    this.controller.abort();
    this.pending?.then(client => client.end(), () => {});
  }

  run<T>(run: SftpOperation<T>, signal?: AbortSignal) {
    return this.use(client => openChannel(client, run, signal), signal);
  }

  async use<T>(run: (client: Client) => Promise<T>, signal?: AbortSignal) {
    this.users++;
    let cancel: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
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

// 文件操作按项目目录和连接身份匹配，终端和智能助手的 Shell 不加入此表。
const opened = new Map<string, { owner: number; connection: ProjectConnection }>();
const selections = new Map<number, ProjectConnection>();
function matches(active: ProjectSsh, target: ProjectSsh) {
  return active.directory === target.directory && active.host === target.host && active.port === target.port &&
    active.username === target.username && active.authId === target.authId &&
    active.authType === target.authType && active.fingerprint === target.fingerprint;
}

export { matches as sameProjectSsh };

function findSelected(target: ProjectSsh) {
  for (const { connection } of opened.values()) if (matches(connection.target, target)) return connection;
  for (const connection of selections.values()) if (matches(connection.target, target)) return connection;
}

// 只共享仍有操作在执行的临时连接，最后一次归还时由 release 移除。
const temporary = new Set<ProjectConnection>();
function findTemporary(target: ProjectSsh) {
  for (const connection of temporary) if (matches(connection.target, target)) return connection;
}

function fileConnection(target: ProjectSsh) {
  const active = findSelected(target) ?? findTemporary(target);
  if (active) return active;
  const connection = new ProjectConnection(target);
  temporary.add(connection);
  return connection;
}

function takeTemporaryOrCreate(target: ProjectSsh) {
  const connection = findTemporary(target);
  if (!connection) return new ProjectConnection(target);
  temporary.delete(connection);
  return connection;
}

// 配置变更后旧操作可以完成，后续请求不能再借用旧目录或已撤销凭据的连接。
export function retireTemporarySsh(previous?: ProjectSsh, next?: ProjectSsh) {
  if (!previous || (next && matches(previous, next))) return;
  for (const connection of temporary) {
    const revoked = previous.authId && previous.authId !== next?.authId && connection.target.authId === previous.authId;
    if (revoked || matches(connection.target, previous)) temporary.delete(connection);
  }
}

export function openProjectSsh(id: string, target: ProjectSsh, owner: number, notify: Notify, retry = false) {
  const cached = opened.get(id);
  const reuse = cached?.owner === owner && matches(cached.connection.target, target);
  if (!reuse) cached?.connection.destroy();
  const connection = reuse ? cached.connection : takeTemporaryOrCreate(target);
  opened.set(id, { owner, connection });
  connection.open(notify, retry);
}

export function closeProjectSsh(id: string, replacement?: ProjectSsh) {
  const cached = opened.get(id);
  if (!cached || (replacement && matches(cached.connection.target, replacement))) return;
  cached.connection.destroy();
  opened.delete(id);
}

export function closeWindowProjects(owner: number, uploadsStopped?: Promise<void>) {
  for (const [id, cached] of opened) {
    if (cached.owner !== owner) continue;
    if (!uploadsStopped) closeProjectSsh(id);
    // 重载后窗口 ID 不变。新页面已接管的连接不能被旧页面的清理关闭。
    else void uploadsStopped.then(() => {
      if (opened.get(id) === cached) closeProjectSsh(id);
    });
  }
}

export function selectProjectSsh(input?: unknown, owner = 0) {
  const target = projectSsh(input);
  const previous = selections.get(owner);
  const next = target && (findSelected(target) ?? takeTemporaryOrCreate(target));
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
    const login = draft === undefined ? undefined : await loginCredentials(target, draft);
    return await new ProjectConnection(target, login).run(async (sftp): Promise<SshStatus> => {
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
  target: ProjectSsh, run: SftpOperation<T>, signal?: AbortSignal,
): Promise<T> {
  return fileConnection(target).run(run, signal);
}

export function withProjectClient<T>(target: ProjectSsh, run: (client: Client) => Promise<T>) {
  return fileConnection(target).use(run);
}

// 每次操作独占 SFTP 通道，取消一个任务不关闭其它通道。
async function openChannel<T>(client: Client, run: SftpOperation<T>, signal?: AbortSignal) {
  let channel: SFTPWrapper | undefined;
  let done = false;
  let rejectRequest: (reason: unknown) => void;
  const closed = () => rejectRequest(new SshError('failed'));
  const abort = () => rejectRequest(signal?.reason);
  // 写入开始后由写入方检查取消并清理临时文件，不能抢先断开通道。
  const beginWrite = () => {
    signal?.throwIfAborted();
    signal?.removeEventListener('abort', abort);
  };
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
        run(sftp, beginWrite).then(resolve, reject);
      });
    });
  } finally {
    done = true;
    signal?.removeEventListener('abort', abort);
    client.off('close', closed);
    channel?.end();
  }
}
