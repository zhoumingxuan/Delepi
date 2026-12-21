import { randomUUID } from 'node:crypto';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import path, { posix } from 'node:path';
import { promisify } from 'node:util';
import type { SFTPWrapper } from 'ssh2';
import type { ProjectUpload, UploadResult } from '../../../shared/project-files';
import { trackUpload, withProjectPath } from '../ssh/directory';
import { commitFile, ProjectFileError, validateRelative } from './common';

type Upload = Pick<ProjectUpload, 'target' | 'relative' | 'path' | 'keepBoth'>;
type Progress = (sent: number, total: number) => void;
const changed = '上传期间本机文件已更改，请重新上传';

// 硬断线时服务器可能已写入部分内容。仅同一来源和目标重试成功后，清理本次运行中确实创建过的文件。
const interrupted = new Map<string, { owner: string; size: number }>();

async function clearInterrupted(sftp: SFTPWrapper, owner: string) {
  for (const [temp, record] of interrupted) {
    if (record.owner !== owner) continue;
    try {
      const attrs = await promisify(sftp.lstat.bind(sftp))(temp);
      if (attrs.isFile() && attrs.size <= record.size && (attrs.mode & 0o777) === 0o600) {
        await promisify(sftp.unlink.bind(sftp))(temp);
      }
    } catch (error) {
      if ((error as { code?: number }).code !== 2) continue;
    }
    interrupted.delete(temp);
  }
}

function errorMessage(error: unknown) {
  if (error instanceof ProjectFileError) return error.message;
  switch ((error as { code?: string | number })?.code) {
    case 'ENOENT': return '找不到本机文件，请重新选择';
    case 'EACCES': case 'EPERM': return '无法读取本机文件，请检查访问权限';
    case 2: return '找不到远端目录，请刷新后重试';
    case 3: return '没有写入远端目录的权限';
    case 4: return '无法写入远端目录，请检查权限和可用空间';
    default: return '上传失败，请检查文件和远端连接';
  }
}

async function exists(sftp: SFTPWrapper, file: string) {
  try { await promisify(sftp.lstat.bind(sftp))(file); return true; }
  catch (error) {
    if ((error as { code?: number }).code === 2) return false;
    throw error;
  }
}

// 每批写入量固定，只累计服务端已确认的字节。当前批全部结束后才能复用缓冲区或关闭句柄。
async function transfer(source: FileHandle, size: number, sftp: SFTPWrapper, handle: Buffer,
  signal: AbortSignal, progress: Progress) {
  const write = promisify(sftp.write.bind(sftp));
  const chunkSize = 30 * 1024;
  const buffer = Buffer.allocUnsafe(Math.min(size, chunkSize * 16));
  let sent = 0;
  while (sent < size) {
    signal.throwIfAborted();
    const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - sent), sent);
    if (!bytesRead) throw new ProjectFileError(changed);
    signal.throwIfAborted();
    const batch: Promise<void>[] = [];
    for (let offset = 0; offset < bytesRead; offset += chunkSize) {
      const length = Math.min(chunkSize, bytesRead - offset);
      batch.push(write(handle, buffer, offset, length, sent + offset).then(() => {
        sent += length;
        if (!signal.aborted) progress(sent, size);
      }));
    }
    const failed = (await Promise.allSettled(batch)).find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  signal.throwIfAborted();
  if ((await promisify(sftp.fstat.bind(sftp))(handle)).size !== size) {
    throw new ProjectFileError('远端文件大小不符，请重新上传');
  }
}

async function upload(sftp: SFTPWrapper, directory: string, request: Upload, signal: AbortSignal, progress: Progress): Promise<UploadResult> {
  signal.throwIfAborted();
  const name = path.basename(request.path);
  const destination = posix.join(directory, name);
  if (!(await promisify(sftp.lstat.bind(sftp))(directory)).isDirectory()) throw new ProjectFileError('请选择远端文件夹');
  if (!request.keepBoth && await exists(sftp, destination)) return { conflict: true };
  const original = await lstat(request.path);
  if (!original.isFile()) throw new ProjectFileError('请选择本机普通文件');
  progress(0, original.size);
  signal.throwIfAborted();

  const temp = posix.join(directory, '.delepi-' + randomUUID() + '.tmp');
  const handle = await new Promise<Buffer>((resolve, reject) => {
    sftp.open(temp, 'wx', 0o600, (error, value) => error ? reject(error) : resolve(value));
  });
  const { host, port, username, authId, fingerprint } = request.target;
  const owner = JSON.stringify([host, port, username, authId, fingerprint, directory, request.path]);
  const untrack = trackUpload(request.target, temp);
  let committed = false, disconnected = false;
  const closed = () => {
    disconnected = true;
    untrack();
    if (!committed) interrupted.set(temp, { owner, size: original.size });
  };
  sftp.once('close', closed);
  try {
    try {
      const source = await open(request.path, 'r');
      try { await transfer(source, original.size, sftp, handle, signal, progress); }
      finally { await source.close(); }
    } finally { await promisify(sftp.close.bind(sftp))(handle); }
    const current = await lstat(request.path);
    if (original.size !== current.size || original.ino !== current.ino || original.dev !== current.dev ||
        original.mtimeMs !== current.mtimeMs || original.ctimeMs !== current.ctimeMs) throw new ProjectFileError(changed);

    return await commitFile<UploadResult>('ssh:' + destination, async () => {
      signal.throwIfAborted();
      if (await promisify(sftp.realpath.bind(sftp))(directory) !== directory) {
        throw new ProjectFileError('远端目录已变化，请刷新后重试');
      }
      // 仅在提交时确定副本名。普通 SFTP rename 不替换已有文件，保留同名竞态中的先写入者。
      const parts = posix.parse(name);
      for (let index = 0; ; index++) {
        signal.throwIfAborted();
        const candidate = index ? `${parts.name} (${index})${parts.ext}` : name;
        const file = posix.join(directory, candidate);
        if (!await exists(sftp, file)) {
          signal.throwIfAborted();
          try {
            await promisify(sftp.rename.bind(sftp))(temp, file);
            committed = true;
            await clearInterrupted(sftp, owner);
            return { name: candidate };
          } catch (error) {
            if (!await exists(sftp, file)) throw error;
          }
        }
        if (!request.keepBoth) return { conflict: true };
      }
    });
  } finally {
    if (!committed && !disconnected) await promisify(sftp.unlink.bind(sftp))(temp).catch(() => {});
    sftp.off('close', closed);
    untrack();
  }
}

export async function uploadProjectFile(request: Upload, signal: AbortSignal, progress: Progress): Promise<UploadResult> {
  if (signal.aborted) return { cancelled: true };
  if (typeof request?.path !== 'string' || !path.isAbsolute(request.path)) return { error: '请选择本机文件' };
  try {
    if (request.relative !== '') validateRelative(request.relative);
    validateRelative(path.basename(request.path));
  } catch { return { error: '文件名或远端目录无效' }; }
  const result = await withProjectPath(request.target, request.relative, '无法访问远端目录，请刷新后重试',
    (sftp, directory) => upload(sftp, directory, request, signal, progress).catch(error => ({ error: errorMessage(error) })));
  return signal.aborted && !('name' in result) ? { cancelled: true } : result;
}
