import { realpath, lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import { formatPatch, structuredPatch } from 'diff';
import { diffFileLimit, diffSizeError, type ProjectFiles, type VersionRequest, type VersionSource,
  type VersionView, type ProjectChange } from '../../../shared/project-files';
import { readSnapshot } from '../ssh/project-file';
import { canonicalProjectRoot, withProjectSftp } from '../ssh/client';
import { projectSsh } from '../../../shared/project-ssh';
import { digest, fileOperation, ProjectFileError, textLimit, validateRelative } from './common';
import { readLocal } from './local';
import { decode } from './text';
import { MissingRepository, openStore, type Store } from './version-store';
import { cacheIgnores, remoteChanges } from './remote-changes';

type ReadMode = 'save' | 'compare' | 'stat';

function withRemoteReader<T>(target: Exclude<VersionSource['target'], string>, mode: ReadMode,
  run: (read: (relative: string) => Promise<Buffer | undefined>) => Promise<T>) {
  const ssh = projectSsh(target);
  if (!ssh) throw new ProjectFileError('远端项目目录无效');
  const limit = mode === 'save' ? textLimit : diffFileLimit;
  return withProjectSftp(ssh, async sftp => {
    const canonical = promisify(sftp.realpath.bind(sftp));
    const root = await canonicalProjectRoot(sftp, ssh.directory);
    return run(async relative => {
      const file = path.posix.join(root, relative);
      try {
        if (await canonical(file) !== file) throw new ProjectFileError('文件位置已变化，请刷新目录');
        if (mode === 'stat') {
          const stat = await promisify(sftp.lstat.bind(sftp))(file);
          if (!stat.isFile()) throw new ProjectFileError('仅支持对比普通文件');
          if (stat.size > limit) throw new ProjectFileError(diffSizeError);
          return;
        }
        return (await readSnapshot(sftp, file, limit)).bytes;
      } catch (err) {
        if ((err as { code?: number }).code === 2) return undefined;
        throw err;
      }
    });
  });
}

export async function currentFile({ target, relative }: VersionSource, mode: ReadMode = 'save') {
  if (typeof target !== 'string') return withRemoteReader(target, mode, read => read(relative));
  const limit = mode === 'save' ? textLimit : diffFileLimit;
  const root = await realpath(target);
  const file = path.join(root, relative);
  try {
    if (path.relative(file, await realpath(file))) {
      throw new ProjectFileError('文件位置已变化，请刷新目录');
    }
    if (mode === 'stat') {
      const stat = await lstat(file);
      if (!stat.isFile()) throw new ProjectFileError('仅支持对比普通文件');
      if (stat.size > limit) throw new ProjectFileError(diffSizeError);
      return;
    }
    return (await readLocal(file, limit)).bytes;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export function compare(relative: string, previous?: Buffer, current?: Buffer) {
  if ((previous?.length ?? 0) > diffFileLimit || (current?.length ?? 0) > diffFileLimit) return { notice: diffSizeError };
  if (!previous && !current) return { notice: '该版本中也没有此文件' };
  if (current && previous?.equals(current)) return { notice: '与所选版本一致' };
  if (/\.(docx|xlsx)$/i.test(relative)) {
    const kind = /\.docx$/i.test(relative) ? 'Word 文档' : 'Excel 工作簿';
    return { notice: (!previous ? '新增' : !current ? '删除' : '已修改') + kind + '，暂不支持内容对比' };
  }
  const before = previous ? decode(previous).text : '';
  const after = current ? decode(current).text : '';
  if (before === after) return { notice: !previous ? '新增空文件' : !current ? '删除空文件' : '仅换行符或编码标记有变化' };
  const patch = structuredPatch(previous ? 'a/' + relative : '/dev/null', current ? 'b/' + relative : '/dev/null',
    before, after, '', '', { context: diffFileLimit, timeout: 500 });
  return patch ? { patch: formatPatch(patch) } : { notice: '改动较多，无法显示完整对比' };
}

async function localChanges(store: Store) {
  const lines = (await store.git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.']))
    .toString().split('\0').filter(Boolean);
  const files: ProjectChange[] = [];
  const prefix = await store.text('rev-parse', '--show-prefix');
  for (const row of lines) {
    const flags = row.slice(0, 2);
    const relative = row.slice(3 + prefix.length);
    files.push({ relative, status: flags === '??' || flags.includes('A') ? 'A' : flags.includes('D') ? 'D' : 'M',
      staged: flags[0] !== ' ' && flags[0] !== '?' });
    if (files.length >= 2000) break;
  }
  return { files, notice: lines.length > files.length ? '仅显示前 2000 项' : undefined };
}

export const changes: ProjectFiles['changes'] = target => fileOperation('无法核对项目更改，请检查连接与目录权限', () => exclusive(async () => {
  try {
    const store = await openStore(target);
    const list = await (typeof target === 'string' ? localChanges(store) : remoteChanges(store, target));
    return { ...list, last: store.head };
  } catch (error) {
    if (error instanceof MissingRepository) return { error: error.message, uninitialized: true as const };
    throw error;
  }
}));

// 所有项目窗口共用一个队列。失败只返回给当前调用，不阻塞下一项。
let pending = Promise.resolve();
export function exclusive<T>(run: () => Promise<T>) {
  const result = pending.then(run);
  pending = result.then(() => {}, () => {});
  return result;
}

async function saveBatch(store: Store, request: Extract<VersionRequest, { action: 'saveBatch' }>): Promise<VersionView> {
  const { target, files, last } = request;
  if (last !== store.head) throw new ProjectFileError('版本已更新，请刷新后重新核对');
  if (!Array.isArray(files) || !files.length) throw new ProjectFileError('请选择要提交的文件');
  const selected = new Map<string, ProjectChange>();
  for (const file of files) {
    validateRelative(file.relative);
    if (selected.has(file.relative) || file.staged || !['A', 'M', 'D'].includes(file.status)) {
      throw new ProjectFileError('选择的文件无效，请刷新后重试');
    }
    selected.set(file.relative, file);
  }
  const message = request.message.trim().slice(0, 120) || `更新 ${selected.size} 个文件`;
  if (typeof target !== 'string') {
    const ignored = await cacheIgnores(store, files.filter(f => f.status === 'A').map(f => f.relative));
    if (ignored.size) throw new ProjectFileError('所选文件已被缓存规则忽略，请刷新后核对');
  }
  const save = (read: (relative: string) => Promise<Buffer | undefined>) => store.saveMany([...selected.keys()], message, async relative => {
    const file = selected.get(relative)!;
    const bytes = await read(relative);
    if ((file.status === 'D') !== !bytes || (file.version && (!bytes || digest(bytes) !== file.version))) {
      throw new ProjectFileError(relative + ' 已变化，请刷新后重新核对');
    }
    return bytes;
  });
  const id = await (typeof target === 'string' ? save(relative => currentFile({ target, relative })) : withRemoteReader(target, 'save', save));
  return { history: [], version: '', last: id, ref: id, changed: false };
}

export const versions: ProjectFiles['versions'] = request => fileOperation('无法访问文件或项目版本库', () =>
  exclusive(async (): Promise<VersionView | null> => {
    const store = await openStore(request.target);
    if (request.action === 'saveBatch') return saveBatch(store, request);
    if (request.action !== 'compare' && request.action !== 'save') throw new ProjectFileError('操作无效');
    const { relative } = request;
    validateRelative(relative);
    const history = await store.history(relative);
    if (typeof request.target !== 'string' && !history.length && (await cacheIgnores(store, [relative])).size) {
      throw new ProjectFileError('本机版本缓存已忽略此文件');
    }
    const bytes = await currentFile(request, request.action);
    const latest = await store.read(relative, store.head, request.action === 'compare' ? diffFileLimit : undefined);
    if (latest === undefined && !bytes && (request.action === 'save' || !history.length)) {
      throw new ProjectFileError('文件已不存在，请刷新更改列表');
    }
    const version = bytes ? digest(bytes) : 'deleted';
    const last = store.head;
    const changed = bytes ? !latest?.equals(bytes) : latest !== undefined;
    if (request.action === 'save') {
      if (version !== request.version || last !== request.last) {
        throw new ProjectFileError('文件或版本已更新，请刷新后重新核对');
      }
      if (!changed) throw new ProjectFileError('内容未变，无需重复提交');
      const message = request.message.trim().slice(0, 120) || (bytes ? '更新 ' : '删除 ') + relative;
      const id = await store.save(relative, bytes, message);
      history.unshift({ id, message, time: Date.now() });
      return { history: history.slice(0, 30), version, last: id, ref: id, changed: false, notice: '已提交至本机仓库' };
    }
    const ref = request.ref || history[0]?.id || '';
    if (ref && !history.some(item => item.id === ref)) throw new ProjectFileError('版本不存在，请刷新');
    const previous = ref && ref !== history[0]?.id ? await store.read(relative, ref, diffFileLimit) : latest;
    if (previous === null) return { history, version, last, ref, changed, notice: diffSizeError };
    let detail;
    try { detail = compare(relative, previous, bytes); }
    catch (error) {
      detail = { notice: error instanceof ProjectFileError ? error.message : '无法逐行对比此文件' };
    }
    return { history, version, last, ref, changed, ...detail };
  }));
