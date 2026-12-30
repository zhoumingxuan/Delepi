import { createPrivateKey, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app, desktop } from '../task-server/desktop';
import { safeStorage } from 'electron';
import { utils } from 'ssh2';
import { sshStatus, sshTarget, type SshCredentials, type SshStatus, type SshTarget } from '../../../shared/project-ssh';

export class SshError extends Error {
  constructor(readonly status: SshStatus) { super(sshStatus[status]); }
}

const directory = () => path.join(app.getPath('userData'), 'ssh-credentials');
const endpoint = (target: SshTarget) =>
  JSON.stringify([target.host.toLowerCase(), target.port, target.username]);

function validate(input: unknown): SshCredentials {
  const data = input as SshCredentials | undefined;
  if (data?.type === 'password' && typeof data.password === 'string' && data.password.length) {
    return { type: 'password', password: data.password };
  }
  if (data?.type === 'privateKey' && typeof data.privateKey === 'string' && data.privateKey.length <= 65536) {
    const passphrase = typeof data.passphrase === 'string' && data.passphrase || undefined;
    let privateKey = data.privateKey.trim();
    // ssh2 解析传统 PEM 和 OpenSSH。将无口令 PKCS#8 转成同一密钥的传统 PEM。
    if (privateKey.startsWith('-----BEGIN PRIVATE KEY-----')) {
      try {
        const key = createPrivateKey(privateKey);
        if (key.asymmetricKeyType === 'rsa') privateKey = key.export({ type: 'pkcs1', format: 'pem' }).toString();
        else if (key.asymmetricKeyType === 'ec') privateKey = key.export({ type: 'sec1', format: 'pem' }).toString();
      } catch { throw new SshError('key'); }
    }
    const key = utils.parseKey(privateKey, passphrase);
    if (key instanceof Error || Array.isArray(key) || !key.isPrivateKey()) throw new SshError('key');
    return { type: 'privateKey', privateKey, passphrase };
  }
  throw new SshError('credentials');
}

async function available() {
  return await safeStorage.isAsyncEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
}

export async function saveCredentials(input: unknown, value: unknown) {
  const target = sshTarget(input);
  if (!target) return { error: sshStatus.invalid };
  try {
    const credentials = validate(value);
    if (!await available()) return { error: '系统密钥存储不可用，请先解锁系统密钥环' };
    const data = await safeStorage.encryptStringAsync(JSON.stringify({ endpoint: endpoint(target), fingerprint: target.fingerprint, credentials }));
    const authId = randomUUID();
    await mkdir(directory(), { recursive: true, mode: 0o700 });
    await writeFile(path.join(directory(), authId), data, { flag: 'wx', mode: 0o600 });
    return { authId, authType: credentials.type };
  } catch (error) {
    return { error: error instanceof SshError ? error.message : '无法安全保存 SSH 凭据' };
  }
}

export async function forgetCredentials(input: unknown) {
  const id = sshTarget(input)?.authId;
  if (id) await unlink(path.join(directory(), id)).catch(() => {});
}

export async function loginCredentials(target: SshTarget, draft?: unknown) {
  if (draft !== undefined) return validate(draft);
  if (desktop) return desktop.call('credentials', target);
  try {
    if (target.authId && await available()) {
      const data = await readFile(path.join(directory(), target.authId));
      const record = JSON.parse((await safeStorage.decryptStringAsync(data)).result);
      if (record.endpoint === endpoint(target) && (!record.fingerprint || record.fingerprint === target.fingerprint) &&
          record.credentials.type === target.authType) {
        return validate(record.credentials);
      }
    }
  } catch { /* 不将密钥库异常或私钥内容传给调用方 */ }
  throw new SshError('credentials');
}
