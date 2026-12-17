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

// 一次操作独占一个客户端。登录测试与文件工具共用信任、认证和清理逻辑。
async function withProjectSsh<T>(
  input: unknown, run: (client: Client) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const target = sshTarget(input);
  if (!target || (target.host.includes(':') && isIP(target.host) !== 6)) throw new SshError('invalid');
  signal?.throwIfAborted();
  const directory = path.join(homedir(), '.ssh');
  const known = await knownHosts(directory, target);
  const authHandler = await authMethods(directory, target.username);
  signal?.throwIfAborted();

  const client = new Client();
  const abort = () => client.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await new Promise<T>((resolve, reject) => {
      let mismatch = false;
      client.on('error', (error: Error & { level?: string }) => {
        const status = mismatch ? 'changed' : error.level === 'client-authentication' ? 'auth'
          : error.level === 'client-timeout' ? 'timeout' : 'failed';
        reject(new SshError(status));
      });
      client.once('timeout', () => reject(new SshError('timeout')));
      client.once('close', () => reject(new SshError('failed')));
      client.once('ready', () => run(client).then(resolve, reject));
      client.connect({
        ...target, authHandler, algorithms: known.algorithms,
        hostVerifier: (key: Buffer) => {
          mismatch = !known.verify(key);
          return !mismatch;
        },
        readyTimeout: 15000, timeout: 30000,
      });
    });
  } finally {
    signal?.removeEventListener('abort', abort);
    client.end();
  }
}

export function remotePath(home: string, directory: string, file = '.') {
  const expand = (value: string) => value === '~' || value.startsWith('~/') ? home + value.slice(1) : value;
  return path.posix.resolve(home, expand(directory), expand(file));
}

export async function checkProjectSsh(input: unknown): Promise<SshStatus> {
  const target = projectSsh(input);
  if (!target) return 'invalid';
  try {
    return await withProjectSftp(target, async (sftp): Promise<SshStatus> => {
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
  return withProjectSsh(target, client => new Promise<T>((resolve, reject) => {
    client.sftp((error, sftp) => {
      if (error) return reject(new SshError('sftp'));
      sftp.on('error', reject);
      sftp.once('close', () => reject(new Error('SFTP 连接已关闭')));
      run(sftp).then(resolve, reject);
    });
  }), signal);
}
