import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { ProjectFiles, ProjectTransfer } from '../../../shared/project-files';
import { withProjectPath } from '../ssh/directory';
import { commitFile, fileOperation, ProjectFileError, validateRelative } from './common';

type Choose = (name: string) => Promise<string | undefined>;
export type DownloadTarget = { path: string; name: string; output: string; key: string; version?: string };
const tempPath = (file: string) => path.join(path.dirname(file), '.delepi-' + randomUUID() + '.tmp');

async function chooseFile(relative: string, choose: Choose) {
  validateRelative(relative);
  const file = await choose(path.posix.basename(relative).replace(/[<>"?*|]/g, '_'));
  if (!file) return;
  if (!path.isAbsolute(file)) throw new ProjectFileError('请选择本机保存位置');
  return file;
}

async function localVersion(file: string) {
  const stat = await lstat(file, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isFile()) throw new ProjectFileError('请选择本机普通文件作为保存位置');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

async function localTarget(file: string): Promise<DownloadTarget> {
  const name = path.basename(file);
  const output = path.join(await realpath(path.dirname(file)), name);
  const key = process.platform === 'win32' ? output.toLowerCase() : output;
  return { path: file, name, output, key, version: await localVersion(output) };
}

export async function chooseDownload(relative: string, choose: Choose) {
  const file = await chooseFile(relative, choose);
  return file ? localTarget(file) : null;
}

// 排队时本机文件可能已变动。开始前先检查一次，下载期间的改动在替换前核对。
async function verifyDestination(destination: DownloadTarget) {
  const current = await localTarget(destination.path);
  if (current.key !== destination.key || current.version !== destination.version) {
    throw new ProjectFileError('本机保存位置或同名文件已变化，请重新选择保存位置');
  }
}

export async function downloadProjectFile({ target, relative }: Pick<ProjectTransfer, 'target' | 'relative'>,
  destination: DownloadTarget, signal: AbortSignal, progress: (received: number, total: number) => void) {
  const result = await fileOperation('无法保存文件，请检查本机写入权限和剩余空间', async () => {
    await verifyDestination(destination);
    signal.throwIfAborted();
    const temp = tempPath(destination.output);
    const file = await open(temp, 'wx', 0o600);
    let saved = false;
    try {
      const received = await withProjectPath(target, relative, '下载失败，请检查远端文件和连接',
        async (sftp, source) => {
          const stat = promisify(sftp.lstat.bind(sftp));
          const original = await stat(source);
          signal.throwIfAborted();
          if (!original.isFile()) throw new ProjectFileError('仅支持下载普通文件');
          const { size } = original;
          progress(0, size);
          let bytes = 0;
          const meter = new Transform({
            transform(chunk, _, next) {
              bytes += chunk.length;
              if (bytes < size) progress(bytes, size);
              next(null, chunk);
            },
          });
          const output = file.createWriteStream();
          try {
            await pipeline(sftp.createReadStream(source), meter, output, { signal });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new ProjectFileError('本机剩余空间不足');
            throw error;
          }
          if (output.bytesWritten !== size) throw new ProjectFileError('文件传输不完整，请重试');
          const current = await stat(source);
          if (size !== current.size || original.mtime !== current.mtime) throw new ProjectFileError('下载期间远端文件已更改，请重试');
          if (size) progress(size, size);
          return { size };
        }, signal).finally(() => file.close());
      if ('error' in received) return received;
      return await commitFile(destination.key, async () => {
        await verifyDestination(destination);
        signal.throwIfAborted();
        await rename(temp, destination.output);
        saved = true;
        return { name: destination.name, size: received.size };
      });
    } finally {
      if (!saved) await unlink(temp).catch(() => {});
    }
  });
  return signal.aborted && !('name' in result) ? { cancelled: true as const } : result;
}

// 项目树只导出已保存的文件。先写本机同目录临时文件，传输失败时保留原有目标。
export function saveAs(choose: Choose): ProjectFiles['saveAs'] {
  return ({ target, relative }) => fileOperation('另存为失败，请检查文件和保存位置', async () => {
    if (typeof target !== 'string') {
      const file = await chooseDownload(relative, choose);
      if (!file) return null;
      const result = await downloadProjectFile({ target, relative }, file, new AbortController().signal, () => {});
      return 'name' in result ? { path: file.path } : 'error' in result ? result : null;
    }
    const destination = await chooseFile(relative, choose);
    if (!destination) return null;
    if (!path.isAbsolute(target)) throw new ProjectFileError('项目目录无效');
    const source = path.join(await realpath(target), relative);
    if (path.relative(source, await realpath(source)) || !(await lstat(source)).isFile()) {
      throw new ProjectFileError('文件位置已变化，请刷新目录');
    }
    const output = path.join(await realpath(path.dirname(destination)), path.basename(destination));
    if (!path.relative(source, output)) throw new ProjectFileError('请选择其他位置或文件名');
    const temp = tempPath(destination);
    let saved = false;
    try {
      await copyFile(source, temp, constants.COPYFILE_EXCL);
      await rename(temp, destination);
      saved = true;
      return { path: destination };
    } finally {
      if (!saved) await unlink(temp).catch(() => {});
    }
  });
}
