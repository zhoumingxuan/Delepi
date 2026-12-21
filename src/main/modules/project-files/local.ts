import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DirectoryListing } from '../../../shared/project-files';
import { commitFile, compareEntries, digest, ProjectFileError, requireVersion, textLimit, type ReadRange, type WriteReplacement } from './common';
import { diffFileLimit, diffSizeError, openFileLimit, openSizeError } from '../../../shared/project-files';

function absolute(input: unknown) {
  if (typeof input !== 'string') throw new ProjectFileError('文件路径无效');
  const name = /^file:/i.test(input) ? fileURLToPath(input) : input;
  if (!path.isAbsolute(name)) throw new ProjectFileError('请使用完整的本机路径');
  return path.normalize(name);
}

export async function listLocal(input: unknown): Promise<DirectoryListing> {
  const directory = absolute(input);
  const rows = await readdir(directory, { withFileTypes: true });
  const entries = rows.map(row => ({
    name: row.name, type: row.isDirectory() ? 'directory' as const : row.isFile() ? 'file' as const : 'link' as const,
  }));
  entries.sort(compareEntries);
  return { directory, entries };
}

export async function readLocal(input: unknown, limit: number, range?: ReadRange) {
  const file = absolute(input);
  if (!(await lstat(file)).isFile()) throw new ProjectFileError('仅支持打开普通文件');
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ProjectFileError('仅支持打开普通文件');
    if (stat.size > limit) throw new ProjectFileError(limit === openFileLimit ? openSizeError : limit === diffFileLimit ? diffSizeError : '文件过大或格式不支持');
    const { start, end } = range?.(stat.size) ?? { start: 0, end: stat.size };
    const bytes = Buffer.alloc(end - start);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, start + offset);
      if (!result.bytesRead) throw new ProjectFileError('读取时文件发生变化，请重新打开');
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new ProjectFileError('读取时文件发生变化，请重新打开');
    const readOnly = stat.nlink > 1 || !(stat.mode & 0o200) || (stat.mode & 0o7000) ? '只读文件' : undefined;
    return { file, bytes, version: range ? '' : digest(bytes), readOnly, stat };
  } finally {
    await handle.close();
  }
}

export async function replaceLocal(original: Awaited<ReturnType<typeof readLocal>>, bytes: Buffer, limit = textLimit, signal?: AbortSignal) {
  const { file, stat, version } = original;
  await writeLocalReplacement(file, stat, write => write(bytes), async () => {
    const current = await readLocal(file, limit);
    requireVersion(current, version);
    return current.stat;
  }, signal);
  return { version: digest(bytes) };
}

export async function writeLocalReplacement<T>(
  file: string, stat: Stats, produce: WriteReplacement<T>, verify: () => Promise<Stats>, signal?: AbortSignal,
) {
  const tmp = path.join(path.dirname(file), '.delepi-' + randomUUID() + '.tmp');
  const handle = await open(tmp, 'wx', 0o600);
  try {
    let result: T;
    try {
      const owner = await handle.stat();
      if (stat.uid !== owner.uid || stat.gid !== owner.gid) throw new ProjectFileError('无法保留文件的所有者和分组，未覆盖原文件');
      result = await produce(chunk => handle.writeFile(chunk));
      await handle.chmod(stat.mode & 0o777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return await commitFile(process.platform === 'win32' ? file.toLowerCase() : file, async () => {
      const current = await verify();
      if (current.ino !== stat.ino || current.mode !== stat.mode || current.nlink !== stat.nlink ||
          current.uid !== stat.uid || current.gid !== stat.gid) throw new ProjectFileError('文件属性已变化，未覆盖原件');
      signal?.throwIfAborted();
      await rename(tmp, file);
      return result;
    });
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}
