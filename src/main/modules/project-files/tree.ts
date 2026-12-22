import { shell } from 'electron';
import { lstat, mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import path, { posix } from 'node:path';
import { promisify } from 'node:util';
import type { SFTPWrapper } from 'ssh2';
import type { ProjectFiles, TreeRequest } from '../../../shared/project-files';
import { withProjectPath } from '../ssh/directory';
import { commitFile, fileOperation, ProjectFileError, validateRelative } from './common';

const exists = '已有同名文件或文件夹';
const changed = '位置或类型已变化，请刷新目录';
const ok = { ok: true } as const;
const creating = (r: TreeRequest) => r.action === 'newFolder' || r.action === 'newFile';

function validate(r: TreeRequest) {
  if (!r || !['newFile','newFolder','rename','delete'].includes(r.action) ||
      typeof r.directory !== 'boolean' || (creating(r) && !r.directory)) throw new ProjectFileError('操作无效');
  if (!creating(r) || r.relative !== '') validateRelative(r.relative);
  if (r.action === 'delete') return;
  const name = r.name;
  if (!name?.trim() || name.includes('/') || /[\x00-\x1f]/.test(name)) throw new ProjectFileError('请输入有效名称');
  validateRelative(name);
  if (typeof r.target === 'string' && process.platform === 'win32' &&
      (/[<>|"?*]|[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))) {
    throw new ProjectFileError('该名称无法在 Windows 中使用');
  }
}

async function ensureFree(check: Promise<unknown>, absent: number | string) {
  try { await check; }
  catch (error) {
    if ((error as { code?: number | string }).code === absent) return;
    throw error;
  }
  throw new ProjectFileError(exists);
}

async function local(r: TreeRequest, target: string) {
  if (!path.isAbsolute(target)) throw new ProjectFileError('请指定项目目录');
  const root = await realpath(target);
  const item = path.join(root, r.relative);
  const stat = await lstat(item);
  if (path.relative(root, item) !== r.relative.split('/').join(path.sep) ||
      path.relative(item, await realpath(item)) || !(r.directory ? stat.isDirectory() : stat.isFile())) {
    throw new ProjectFileError(changed);
  }
  if (r.action === 'delete') {
    await shell.trashItem(item);
    return ok;
  }
  const dest = path.join(creating(r) ? item : path.dirname(item), r.name!);
  if (r.action === 'rename') {
    await ensureFree(lstat(dest), 'ENOENT');
    await rename(item, dest);
  } else if (r.action === 'newFile') await writeFile(dest, '', { flag: 'wx' });
  else await mkdir(dest);
  return ok;
}

const deleteBatchSize = 16;

// 先枚举整棵目录，遇到无法读取的子目录时不删除任何文件。链接只删除目录项。
async function removeFolder(sftp: SFTPWrapper, root: string) {
  const list = promisify(sftp.readdir.bind(sftp));
  const canonical = promisify(sftp.realpath.bind(sftp));
  const dirs = [root];
  const files = new Map<string, string[]>();
  for (const dir of dirs) {
    if (await canonical(dir) !== dir) throw new ProjectFileError(changed);
    const children: string[] = [];
    for (const { filename, attrs } of await list(dir)) {
      if (filename === '.' || filename === '..') continue;
      if (!filename || /[\/\0]/.test(filename)) throw new ProjectFileError(changed);
      (attrs.isDirectory() && !attrs.isSymbolicLink() ? dirs : children).push(posix.join(dir, filename));
    }
    if (children.length) files.set(dir, children);
  }
  const unlink = promisify(sftp.unlink.bind(sftp));
  const rmdir = promisify(sftp.rmdir.bind(sftp));
  for (const [dir, children] of files) {
    // 同一批只核验一次父目录，复用当前 SFTP 通道。即使失败也等已发出的请求结束。
    for (let i = 0; i < children.length; i += deleteBatchSize) {
      if (await canonical(dir) !== dir) throw new ProjectFileError(changed);
      const results = await Promise.allSettled(children.slice(i, i + deleteBatchSize).map(file => unlink(file)));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
  }
  for (const dir of dirs.reverse()) {
    if (await canonical(dir) !== dir) throw new ProjectFileError(changed);
    await rmdir(dir);
  }
}

async function remote(r: TreeRequest, sftp: SFTPWrapper, item: string) {
  const stat = promisify(sftp.lstat.bind(sftp));
  const entry = await stat(item);
  if (!(r.directory ? entry.isDirectory() : entry.isFile())) throw new ProjectFileError(changed);
  if (r.action === 'delete') {
    if (r.directory) await removeFolder(sftp, item);
    else await promisify(sftp.unlink.bind(sftp))(item);
  } else {
    const dest = posix.join(creating(r) ? item : posix.dirname(item), r.name!);
    await ensureFree(stat(dest), 2);
    if (r.action === 'rename') await promisify(sftp.rename.bind(sftp))(item, dest);
    else if (r.action === 'newFolder') await promisify(sftp.mkdir.bind(sftp))(dest);
    else {
      const handle = await new Promise<Buffer>((resolve, reject) =>
        sftp.open(dest, 'wx', (err, value) => err ? reject(err) : resolve(value)));
      await promisify(sftp.close.bind(sftp))(handle);
    }
  }
  return ok;
}

const busy = new Set<string>();
const pendingDeletes = new Set<string>();

async function modifyEntry(request: TreeRequest, key: string) {
  if (busy.has(key)) throw new ProjectFileError('正在更新目录，请稍后重试');
  busy.add(key);
  try {
    if (typeof request.target === 'string') return await local(request, request.target);
    return await withProjectPath(request.target, request.relative,
      request.action === 'delete' ? '远端删除未完成，请刷新目录核对' : '无法更新远端目录，请检查连接与权限',
      (sftp, item) => remote(request, sftp, item));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ProjectFileError(exists);
    throw error;
  } finally { busy.delete(key); }
}

export const modify: ProjectFiles['modify'] = request => fileOperation('操作失败，请检查目录和权限', async () => {
  validate(request);
  const key = JSON.stringify(request.target);
  if (request.action !== 'delete' || typeof request.target === 'string') return modifyEntry(request, key);

  // 同项目的删除依次执行。同一路径不能重复排队，避免误删后来出现的同名文件。
  const pathKey = key + '/' + request.relative;
  if (pendingDeletes.has(pathKey)) throw new ProjectFileError('正在删除该文件或文件夹');
  pendingDeletes.add(pathKey);
  try { return await commitFile('ssh-delete:' + key, () => modifyEntry(request, key)); }
  finally { pendingDeletes.delete(pathKey); }
});
