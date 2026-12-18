import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import path from 'node:path';
import { Client, type AnyAuthMethod, type ServerHostKeyAlgorithm, type SFTPWrapper } from 'ssh2';
import { projectSsh, sshStatus, sshTarget, type SshStatus, type SshTarget } from '../../../shared/project-ssh';

export class SshError extends Error {
  constructor(readonly status: SshStatus) {
    super(sshStatus[status]);
  }
}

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
  if (!keys.size) throw new SshError('unknown');
  return {
    algorithms: { serverHostKey: [...algorithms] },
    verify: (key: Buffer) => {
      const encoded = key.toString('base64');
      return keys.has(encoded) && !revoked.has(encoded);
    },
  };
}

async function authMethods(directory: string, username: string) {
  const methods: AnyAuthMethod[] = [];
  const agent = process.env.SSH_AUTH_SOCK ||
    (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : '');
  if (agent) methods.push({ type: 'agent', username, agent });
  for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
    const key = await readFile(path.join(directory, name)).catch(() => undefined);
    if (key) methods.push({ type: 'publickey', username, key });
  }
  if (!methods.length) throw new SshError('auth');
  return methods;
}

async function connect(input: SshTarget, signal: AbortSignal, disconnected: () => void): Promise<Client> {
  const target = sshTarget(input);
  if (!target || (target.host.includes(':') && isIP(target.host) !== 6)) throw new SshError('invalid');
  signal.throwIfAborted();
  const directory = path.join(homedir(), '.ssh');
  const known = await knownHosts(directory, target);
  const authHandler = await authMethods(directory, target.username);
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
        ...target, authHandler, algorithms: known.algorithms,
        hostVerifier: (key: Buffer) => {
          mismatch = !known.verify(key);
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
  constructor(readonly target: SshTarget) {}

  ready() {
    if (!this.pending) {
      const clear = () => { if (this.pending === pending) this.pending = undefined; };
      const pending = connect(this.target, this.controller.signal, clear);
      this.pending = pending;
      pending.catch(clear);
    }
    return this.pending;
  }

  release() {
    if (this.users || selected === this) return;
    this.controller.abort();
    this.pending?.then(client => client.end(), () => {});
  }

  async run<T>(run: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal) {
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
      return await openChannel(client, run, signal);
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
      this.users--;
      this.release();
    }
  }
}

let selected: ProjectConnection | undefined;
function matches(target: SshTarget) {
  const active = selected?.target;
  return active && active.host === target.host && active.port === target.port && active.username === target.username;
}

export function selectProjectSsh(input?: unknown) {
  const target = projectSsh(input);
  if (target && matches(target)) return;
  const previous = selected;
  selected = target ? new ProjectConnection(target) : undefined;
  previous?.release();
  // 登录失败由正常的目录读取展示。再次操作时重新连接，不重放失败的读写。
  selected?.ready().catch(() => {});
}

export function remotePath(home: string, directory: string, file = '.') {
  const expand = (value: string) => value === '~' || value.startsWith('~/') ? home + value.slice(1) : value;
  return path.posix.resolve(home, expand(directory), expand(file));
}

export async function checkProjectSsh(input: unknown): Promise<SshStatus> {
  const target = projectSsh(input);
  if (!target) return 'invalid';
  try {
    return await new ProjectConnection(target).run(async (sftp): Promise<SshStatus> => {
      const home = await promisify(sftp.realpath.bind(sftp))('.');
      try {
        const dir = await promisify(sftp.opendir.bind(sftp))(remotePath(home, target.directory));
        await promisify(sftp.close.bind(sftp))(dir);
        return 'connected';
      } catch {
        return 'directory';
      }
    });
  } catch (error) {
    return error instanceof SshError ? error.status : 'failed';
  }
}

export function withProjectSftp<T>(
  target: SshTarget, run: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const connection = selected && matches(target) ? selected : new ProjectConnection(target);
  return connection.run(run, signal);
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
