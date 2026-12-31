import { compareEntries, ProjectFileError } from '../project-files/common';
import type { SFTPWrapper } from 'ssh2';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { projectSsh, type ProjectSsh } from '../../../shared/project-ssh';
import type { DirectoryEntry, DirectoryListing, ProjectFiles } from '../../../shared/project-files';
import { canonicalProjectRoot, SshError, withProjectSftp } from './client';

const validName = (name: string) => !!name && name !== '.' && name !== '..' && !/[/\0\r\n]/.test(name);

// 仅隐藏本进程已独占创建且正在写入的文件，不按文件名模式排除用户文件。
const uploads = new Map<string, { target: ProjectSsh; path: string }>();
export function trackUpload(target: ProjectSsh, path: string) {
  const name = posix.basename(path);
  uploads.set(name, { target, path });
  return () => { uploads.delete(name); };
}

export function isActiveUpload(input: unknown, directory: string, name: string) {
  if (!uploads.size || typeof input === 'string') return false;
  const active = uploads.get(posix.basename(name));
  if (!active || active.path !== posix.join(directory, name)) return false;
  const target = projectSsh(input);
  return !!target && target.host.toLowerCase() === active.target.host.toLowerCase() &&
    target.port === active.target.port && target.username === active.target.username &&
    target.authId === active.target.authId && target.fingerprint === active.target.fingerprint;
}

export async function withProjectPath<T>(
  input: unknown, relative: unknown, fallback: string,
  run: (sftp: SFTPWrapper, path: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<T | { error: string }> {
  const target = projectSsh(input);
  if (!target || typeof relative !== 'string' || (relative && !relative.split('/').every(validName))) {
    return { error: '远端路径无效' };
  }
  try {
    return await withProjectSftp(target, async sftp => {
      const root = await canonicalProjectRoot(sftp, target.directory);
      return run(sftp, await resolveProjectPath(sftp, root, relative));
    }, signal);
  } catch (error) {
    return { error: error instanceof SshError || error instanceof ProjectFileError ? error.message : fallback };
  }
}

export async function resolveProjectPath(sftp: SFTPWrapper, root: string, relative: string) {
  if (!relative) return root;
  if (typeof relative !== 'string' || !relative.split('/').every(validName)) throw new ProjectFileError('远端路径无效');
  const path = posix.join(root, relative);
  if (await promisify(sftp.realpath.bind(sftp))(path) !== path) {
    throw new ProjectFileError('文件位置已变化，请刷新目录');
  }
  return path;
}

export async function readDirectory(sftp: SFTPWrapper, directory: string, target: unknown) {
  const rows = await promisify(sftp.readdir.bind(sftp))(directory);
  const entries: DirectoryEntry[] = [];
  for (const { filename: name, attrs } of rows) {
    if (!validName(name) || isActiveUpload(target, directory, name)) continue;
    entries.push({ name, type: attrs.isDirectory() ? 'directory' : attrs.isSymbolicLink() ? 'link' : 'file' });
  }
  entries.sort(compareEntries);
  return { directory, entries };
}

export function listProjectDirectory(input: unknown, relative: unknown): Promise<DirectoryListing> {
  return withProjectPath(input, relative, '无法读取目录，请检查路径或权限', async (sftp, path) => {
    // 目录时间用于后续增量检查，与本层列表并行读取，不逐项 stat。
    const [attrs, listing] = await Promise.all([
      promisify(sftp.stat.bind(sftp))(path).catch(() => undefined),
      readDirectory(sftp, path, input),
    ]);
    return { ...listing, mtime: stableMtime(attrs?.mtime) };
  });
}

// SFTP 只有秒级精度。当读取与目录修改处在同一秒时，下一轮再核对一次。
// 时钟不同步的服务器也可以通过主动刷新强制重新读取。
function stableMtime(mtime?: number) {
  return mtime !== undefined && Math.abs(Date.now() - mtime * 1000) > 1000 ? mtime : undefined;
}

// 一轮共用一个 SFTP 通道，只检查展开的目录，未变化时不传文件列表。
export const refreshRemote: ProjectFiles['refreshRemote'] = (target, folders) =>
  withProjectPath(target, '', '暂时无法刷新目录', async (sftp, root) => {
    const realpath = promisify(sftp.realpath.bind(sftp));
    const stat = promisify(sftp.stat.bind(sftp));
    const updates: { relative: string; listing?: DirectoryListing }[] = [];
    for (const { relative, mtime } of folders) {
      if (typeof relative !== 'string' || (relative && !relative.split('/').every(validName))) continue;
      const path = posix.join(root, relative);
      try {
        if (relative && await realpath(path) !== path) continue;
        const attrs = await stat(path);
        if (mtime !== undefined && attrs.mtime === mtime) {
          updates.push({ relative });
          continue;
        }
        updates.push({ relative, listing: { ...await readDirectory(sftp, path, target), mtime: stableMtime(attrs.mtime) } });
      } catch (error) {
        if (!relative) throw error;
        // 子目录可能刚被移走，父目录的结果会移除对应节点。
      }
    }
    return updates;
  });
