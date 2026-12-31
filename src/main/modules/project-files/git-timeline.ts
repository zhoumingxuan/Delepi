import type { GitCommit, GitRequest, GitResult } from '../../../shared/project-files';
import { ProjectFileError } from './common';
import { location, type Git } from './git-worktree';

type HistoryRequest = Extract<GitRequest, { action: 'timeline' | 'restoreSnapshot' }>;
const changed = '仓库或分支已变化，请刷新时间线';
const pageSize = 30;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function history(git: Git, head: string, offset: number, restricted: boolean): Promise<GitResult> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ProjectFileError('无效的历史位置');
  const commits: GitCommit[] = [];
  if (head) {
    const raw = await git(['log', '-z', '--no-show-signature', '--no-decorate', '--format=%H%x00%at%x00%an%x00%s',
      '--skip=' + offset, '-n', String(pageSize + 1), head, '--', ...(restricted ? ['.'] : [])]);
    const fields = raw.toString().split('\0');
    for (let i = 0; i < fields.length - 1; i += 4) {
      const [id, time, author, message] = fields.slice(i, i + 4);
      if (!oid.test(id) || message === undefined) throw new ProjectFileError('无法读取 Git 提交记录');
      commits.push({ id, time: Number(time) * 1000, author, message });
    }
  }
  return { commits: commits.slice(0, pageSize), more: commits.length > pageSize };
}

async function checkWorktree(git: Git, branch: string, head: string) {
  const raw = await git(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=no', '--ignore-submodules=none']);
  const rows = raw.toString().split('\0').filter(Boolean);
  if (!branch || !rows.includes('# branch.head ' + branch) || !rows.includes('# branch.oid ' + head)) {
    throw new ProjectFileError(changed);
  }
  if (rows.some(line => !line.startsWith('# '))) throw new ProjectFileError('请先处理已暂存或未提交的更改');
  if ((await git(['rev-parse', '--revs-only', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'])).length) {
    throw new ProjectFileError('请先完成当前合并、变基或拣选操作');
  }
  if ((await git(['ls-files', '-v', '-z'])).toString().split('\0').some(row => /^[a-zS] /.test(row))) {
    throw new ProjectFileError('存在跳过工作区检查的文件，请在完整工作区还原');
  }
}

// 不使用 --exclude-standard，忽略文件同样需要保护。文件和目录互换时需核对所有祖先路径。
async function protectUntracked(git: Git, added: string[]) {
  if (!added.length) return;
  const normalize = (s: string) => s.normalize().toLowerCase().replace(/\/$/, '');
  const other = (await git(['ls-files', '--others', '--directory', '-z'])).toString().split('\0').filter(Boolean);
  const entries = new Set(other.map(normalize));
  const incoming = new Set(added.map(normalize));
  function collides(paths: Set<string>, name: string) {
    let path = normalize(name);
    while (path) {
      if (paths.has(path)) return true;
      const end = path.lastIndexOf('/');
      if (end < 0) break;
      path = path.slice(0, end);
    }
    return false;
  }
  const conflict = added.find(name => collides(entries, name)) ?? other.find(name => collides(incoming, name));
  if (conflict) throw new ProjectFileError('还原可能覆盖未跟踪或已忽略的文件，请先移走「' + conflict + '」');
}

export async function timeline(git: Git, request: HistoryRequest): Promise<GitResult> {
  const { cache, root, head, folder } = request;
  const repo = cache ? undefined : await location(git, folder);
  if (repo && repo.root !== root) throw new ProjectFileError(changed);
  const current = (await git(['rev-parse', '--revs-only', 'HEAD'])).toString().trim();
  if (current !== head || (head && !oid.test(head))) throw new ProjectFileError(changed);
  if (request.action === 'timeline') return history(git, head, request.offset, !!repo?.prefix);
  if (repo?.prefix) throw new ProjectFileError('请在仓库根目录还原');
  const { revision, branch, openFiles } = request;
  if (!Array.isArray(openFiles)) throw new ProjectFileError('请重新确认还原目标');
  if (!head || typeof revision !== 'string' || !oid.test(revision) || revision === head) {
    throw new ProjectFileError('请选择当前版本之前的提交');
  }
  await git(['merge-base', '--is-ancestor', revision, head]).catch(() => {
    throw new ProjectFileError('只能还原当前分支历史中的提交');
  });
  const raw = await git(['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', head, revision, '--']);
  if (!raw.length) throw new ProjectFileError('所选版本与当前版本内容一致');
  const added: string[] = [];
  const opened = new Set(openFiles);
  const rows = raw.toString().split('\0');
  for (let i = 0; i < rows.length - 1; i += 2) {
    const row = rows[i], name = rows[i + 1];
    if (!name || name.includes('\ufffd') || !/^:(?:100(?:644|755)|000000) (?:100(?:644|755)|000000) /.test(row)) {
      throw new ProjectFileError('涉及子模块、链接或无法识别的路径，请使用 Git 单独处理');
    }
    if (!cache && opened.has(typeof request.target === 'string' && process.platform === 'win32' ? name.toLowerCase() : name)) {
      throw new ProjectFileError('请保存并关闭「' + name + '」后再还原');
    }
    if (row.endsWith(' A')) added.push(name);
  }
  if (!cache) {
    await checkWorktree(git, branch, head);
    await protectUntracked(git, added);
  }
  if (cache) {
    // 裸缓存没有工作区，以新提交记录快照。只更新核对过的本机引用。
    const message = '还原到 ' + revision.slice(0, 10);
    const id = (await git(['-c', 'user.name=Delepi', '-c', 'user.email=local@delepi.local',
      'commit-tree', revision + '^{tree}', '-p', head, '-m', message])).toString().trim();
    await git(['update-ref', '-m', message, 'HEAD', id, head]);
  } else {
    // 双树合并同时更新索引和工作区，保留 HEAD 及未涉及的文件，不下载 SSH 文件正文。
    await git(['read-tree', '-m', '-u', head, revision]);
  }
  return { done: true, worktreeChanged: !cache };
}
