import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import type { SFTPWrapper, Stats } from 'ssh2';
import { commitFile, digest, ProjectFileError, requireVersion, textLimit, type ReadRange, type WriteReplacement } from '../project-files/common';
import { diffFileLimit, diffSizeError, openFileLimit, openSizeError } from '../../../shared/project-files';

export async function readSnapshot(sftp: SFTPWrapper, path: string, limit: number, range?: ReadRange) {
  const stat = await promisify(sftp.lstat.bind(sftp))(path);
  if (!stat.isFile()) throw new ProjectFileError('仅支持打开普通文件');
  if (stat.size > limit) throw new ProjectFileError(limit === openFileLimit ? openSizeError : limit === diffFileLimit ? diffSizeError : `文件过大，最多可打开 ${limit / textLimit} MB 的文件`);
  const { start, end } = range?.(stat.size) ?? { start: 0, end: stat.size };
  const chunks: Buffer[] = [];
  if (end > start || !range) {
    for await (const chunk of sftp.createReadStream(path, { start, end: range ? end - 1 : limit })) chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length !== end - start) throw new ProjectFileError('读取时文件发生变化，请重新打开');
  const readOnly = (stat.mode & 0o7000) || !(stat.mode & 0o200) ? '只读文件' : undefined;
  return { bytes, version: range ? '' : digest(bytes), stat, readOnly };
}

// 只写独占创建的同目录临时文件。服务端不能直接替换时，不删除或截断原文件。
export async function replaceSnapshot(
  sftp: SFTPWrapper, path: string, original: Awaited<ReturnType<typeof readSnapshot>>, bytes: Buffer, limit: number, signal?: AbortSignal,
) {
  if (bytes.length > limit) throw new ProjectFileError(`修改后超过 ${limit / textLimit} MB，无法保存`);
  if (original.bytes.equals(bytes)) return { version: original.version };
  await writeRemoteReplacement(sftp, path, original.stat, write => write(bytes), async () => {
    const current = await readSnapshot(sftp, path, limit);
    requireVersion(current, original.version);
    return current.stat;
  }, signal);
  return { version: digest(bytes) };
}

export async function writeRemoteReplacement<T>(
  sftp: SFTPWrapper, path: string, stat: Stats, produce: WriteReplacement<T>,
  verify: () => Promise<Stats>, signal?: AbortSignal,
) {
  const tmp = posix.join(posix.dirname(path), '.delepi-' + randomUUID() + '.tmp');
  const handle = await new Promise<Buffer>((resolve, reject) => {
    sftp.open(tmp, 'wx', 0o600, (err, value) => err ? reject(err) : resolve(value));
  });
  try {
    const { uid, gid, mode } = stat;
    let result: T;
    try {
      const owner = await promisify(sftp.fstat.bind(sftp))(handle);
      if (owner.uid !== uid || owner.gid !== gid) throw new ProjectFileError('无法保留文件的所有者和分组，未覆盖原文件');
      let offset = 0;
      const write = promisify(sftp.write.bind(sftp));
      result = await produce(async chunk => {
        signal?.throwIfAborted();
        if (chunk.length) await write(handle, chunk, 0, chunk.length, offset);
        offset += chunk.length;
      });
      await promisify(sftp.fchmod.bind(sftp))(handle, mode & 0o777);
    } finally {
      await promisify(sftp.close.bind(sftp))(handle);
    }
    return await commitFile('ssh:' + path, async () => {
      signal?.throwIfAborted();
      const current = await verify();
      if (current.mode !== mode || current.uid !== uid || current.gid !== gid) {
        throw new ProjectFileError('文件属性已变化，未覆盖原件');
      }
      signal?.throwIfAborted();
      try {
        await promisify(sftp.ext_openssh_rename.bind(sftp))(tmp, path);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Server does not support this extended request') throw error;
        signal?.throwIfAborted();
        await promisify(sftp.rename.bind(sftp))(tmp, path);
      }
      return result;
    });
  } catch (error) {
    await promisify(sftp.unlink.bind(sftp))(tmp).catch(() => {});
    throw error;
  }
}
