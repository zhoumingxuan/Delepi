import { canDiscard, diffFileLimit, diffSizeError, type GitRequest, type GitResult, type GitState, type ProjectFiles } from '../../../shared/project-files';
import { digest, fileOperation, ProjectFileError, validateRelative } from './common';
import { location, probeRepository, subrepositories, withWorktree, type Git } from './git-worktree';
import { modify } from './tree';
import { fullDiffContext, hasCache } from './version-store';
import { currentFile, exclusive } from './versions';
import { isActiveUpload } from '../ssh/directory';

const changed = '仓库或暂存内容已变化，请刷新后重新核对';
const fail = (message: string): never => { throw new ProjectFileError(message); };

// porcelain v2 的 X 和 Y 分别对应暂存区和工作区。保留同一文件的两条记录。
async function status(git: Git, { root, prefix }: Pick<GitState, 'root' | 'prefix'>,
  target: GitRequest['target'], includeIgnored = false): Promise<GitState> {
  const raw = await git(['status', '--porcelain=v2', '--branch', '-z', '--no-renames', '--untracked-files=all',
    ...(includeIgnored ? ['--ignored=matching'] : [])]);
  const remoteList = await git(['remote']);
  const remotes = remoteList.toString().split(/\r?\n/).filter(Boolean);
  const state: GitState = {
    root, prefix, head: '', branch: '', files: [], index: '', outside: false, conflicts: false,
    repositories: [], upstream: '', remote: '', remotes, destination: '', ahead: 0, behind: 0,
  };
  const staged: string[] = [];
  for (const row of raw.toString().split('\0')) {
    if (!row) continue;
    if (row.startsWith('# ')) {
      const [, key, value, count] = row.split(' ');
      if (key === 'branch.head' && value !== '(detached)') state.branch = value;
      if (key === 'branch.oid' && value !== '(initial)') state.head = value;
      if (key === 'branch.upstream') state.upstream = value;
      if (key === 'branch.ab') { state.ahead = Number(value); state.behind = -Number(count); }
      continue;
    }
    if (row.startsWith('! ')) {
      const path = row.slice(2);
      if (isActiveUpload(target, root, path)) continue;
      if (path.startsWith(prefix)) (state.ignored ??= []).push(path.slice(prefix.length).replace(/\/$/, ''));
      continue;
    }
    const untracked = row.startsWith('? ');
    const conflict = row.startsWith('u ');
    const fields = row.split(' ');
    const path = untracked ? row.slice(2) : fields.slice(conflict ? 10 : 8).join(' ');
    if (!path || !['?', '1', 'u'].includes(row[0])) fail('无法识别 Git 更改');
    if (untracked && isActiveUpload(target, root, path)) continue;
    const [x, y] = untracked ? '.U' : fields[1];
    if (conflict) state.conflicts = true;
    if (x !== '.') staged.push(fields[3], fields[4], fields[7], path);
    if (!path.startsWith(prefix)) {
      if (x !== '.') state.outside = true;
      continue;
    }
    const relative = path.slice(prefix.length);
    const submodule = !untracked && fields[2].startsWith('S');
    if ((untracked && path.endsWith('/')) || submodule) {
      state.repositories.push(relative.replace(/\/$/, ''));
      if (untracked) continue;
    }
    const add = (code: string, staged: boolean) => {
      const status = code === 'D' || code === 'A' || code === 'U' ? code : 'M';
      state.files.push({ relative, staged, status });
    };
    if (conflict) state.files.push({ relative, staged: false, status: 'C' });
    else {
      if (x !== '.') add(x, true);
      if (y !== '.' && !submodule) add(y, false);
    }
  }
  state.index = digest(Buffer.from(staged.join('\0')));
  if (state.upstream && state.branch) {
    const info = await git(['for-each-ref', '--format=%(upstream:remotename)%09%(upstream:remoteref)', 'refs/heads/' + state.branch]);
    const [name, ref] = info.toString().trimEnd().split('\t');
    if (remotes.includes(name) && ref?.startsWith('refs/heads/')) {
      state.remote = name;
      state.destination = ref;
    }
  }
  return state;
}

// 只批量查询对象大小，不从 Git 下载正文。新增和删除时允许一侧不存在。
async function objectSizes(git: Git, name: string, refs: string[]) {
  const input = Buffer.from(refs.map(ref => ref + name + '\n').join(''));
  const result = await git(['cat-file', '--batch-check=%(objectsize)'], input);
  const sizes = result.toString().trimEnd().split(/\r?\n/);
  if (sizes.length !== refs.length) fail(changed);
  return sizes.map((value, i) => {
    if (value === refs[i] + name + ' missing') return undefined;
    if (!/^\d+$/.test(value)) fail(changed);
    return Number(value);
  });
}

async function diff(git: Git, request: Extract<GitRequest, { action: 'diff' }>) {
  const { folder, target, file, root } = request;
  const repo = await location(git, folder);
  if (repo.root !== root) fail(changed);
  validateRelative(file.relative);
  const source = { target, relative: folder ? folder + '/' + file.relative : file.relative };
  const name = repo.prefix + file.relative;
  const untracked = file.status === 'U';
  let side: string[] = [];
  let notice: string | undefined;
  if (file.status === 'C') {
    // 冲突的默认联合差异有三个版本。指定一个仍存在的索引版本，生成双栏统一差异。
    const [local, incoming] = await objectSizes(git, name, [':2:', ':3:']);
    const size = local ?? incoming;
    if (size === undefined) return fail(changed);
    if (size > diffFileLimit) return { notice: diffSizeError };
    const ours = local !== undefined;
    side = [ours ? '--ours' : '--theirs'];
    notice = ours ? '本方版本 → 工作区' : '对方版本 → 工作区';
  } else if (!untracked) {
    const sizes = await objectSizes(git, name, file.staged ? ['HEAD:', ':'] : [':']);
    if (sizes.some(size => size !== undefined && size > diffFileLimit)) return { notice: diffSizeError };
    if (file.staged) side = ['--cached'];
  }
  if (!file.staged || untracked || file.status === 'C') await currentFile(source, 'stat');
  // 未跟踪文件直接在仓库所在机器与空文件比较，无需下载文件再拆成逐行数组。
  const bytes = await git(['diff', ...(untracked ? ['--no-index'] : []), fullDiffContext, ...side,
    '--relative', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--',
    ...(untracked ? ['/dev/null'] : []), file.relative]);
  const patch = bytes.toString().replace(/^\* Unmerged path .*\r?\n/, '');
  if (!patch) return { notice: '未发现差异，请刷新更改列表' };
  if (/^Binary files /m.test(patch)) return { notice: '二进制文件已更改，暂不支持逐行比较' };
  return notice ? { patch, notice } : { patch };
}

type Mutation = Extract<GitRequest, { expected: unknown }>;

async function discard(git: Git, request: Mutation, state: GitState, paths: string[]) {
  const selected = new Set(paths);
  const items = state.files.filter(file => canDiscard(file) && selected.has(file.relative));
  if (items.length !== paths.length) return fail(changed);
  const tracked = items.filter(f => f.status !== 'U').map(f => f.relative);
  const untracked = items.filter(f => f.status === 'U').map(f => f.relative);
  // git diff 不含未跟踪文件。仅计算内容摘要，原文件不写入 Git，也不从远端下载。
  const snapshot = tracked.length
    ? await git(['diff', '--binary', '--no-textconv', '--no-ext-diff', '--no-renames', '--', ...tracked]) : Buffer.alloc(0);
  const hashes = untracked.length
    ? await git(['hash-object', '--no-filters', '--stdin-paths'],
      Buffer.from(untracked.map(name => './' + state.prefix + name + '\n').join(''))) : Buffer.alloc(0);
  const restoreVersion = digest(Buffer.from(JSON.stringify([request.folder, tracked, untracked, digest(snapshot), digest(hashes)])));
  if (!request.restoreVersion) return { restoreVersion, untracked };
  if (request.restoreVersion !== restoreVersion) fail('文件已变化，请重新核对后再放弃更改');

  if (tracked.length) {
    await git(['restore', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(tracked.join('\0') + '\0'));
  }
  for (const path of untracked) {
    const relative = request.folder ? request.folder + '/' + path : path;
    const result = await modify({ action: 'delete', target: request.target, relative, directory: false });
    if ('error' in result) fail('未能删除「' + path + '」，请核对更改列表。' + result.error);
  }
}

async function mutate(git: Git, request: Mutation) {
  const { expected, action, paths, message, remote } = request;
  const state = await status(git, await location(git, request.folder), request.target);
  const { branch, head, remotes, destination, files } = state;
  if (!expected || (['root', 'head', 'branch', 'index', 'remote', 'destination'] as const)
    .some(key => expected[key] !== state[key])) fail(changed);
  if (action === 'stage' || action === 'unstage' || action === 'restore') {
    if (!paths?.length || !Array.isArray(paths)) return fail('请选择要操作的文件');
    paths.forEach(validateRelative);
    if (action === 'restore') return discard(git, request, state, paths);
    const available = new Set(files.filter(f => f.staged === (action === 'unstage')).map(f => f.relative));
    if (paths.some(path => !available.has(path))) fail(changed);
    const command = action === 'stage' ? ['add'] : ['reset', '-q'];
    await git([...command, '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(paths.join('\0') + '\0'));
    return;
  }
  if (action === 'commit') {
    if (state.outside) fail('仓库中有项目目录外的暂存内容，无法在此提交');
    if (!branch || state.conflicts || !files.some(f => f.staged)) fail('请检查当前分支、冲突和暂存内容');
    if (typeof message !== 'string' || !message.trim() || message.length > 500) return fail('请填写提交说明');
    const config = (key: string) => git(['config', '--get', key]).then(value => value.toString().trim(), () => '');
    const name = await config('user.name');
    const email = await config('user.email');
    await git(['-c', 'user.name=' + (name || 'Delepi'), '-c', 'user.email=' + (email || 'local@delepi.local'),
      'commit', '-m', message.trim()]);
    return;
  }
  if (state.prefix) fail('同步会影响整个仓库，请打开仓库根目录');
  if (!remote || !remotes.includes(remote)) return fail('请选择已有的远程仓库');
  if (action === 'fetch') {
    await git(['fetch', '--no-recurse-submodules', '--', remote]);
    return;
  }
  if (!branch || !head || state.conflicts) fail('请检查分支、提交记录和冲突');
  if (action === 'publish') {
    if (state.upstream) fail(changed);
    await git(['push', '--set-upstream', '--', remote, 'HEAD:refs/heads/' + branch]);
    return;
  }
  if (!destination || remote !== state.remote) fail('当前分支没有可用的上游');
  if (action === 'sync') {
    if (files.length) fail('请先处理未提交的更改，再同步');
    await git(['fetch', '--no-recurse-submodules', '--', remote, destination]);
    const counts = await git(['rev-list', '--left-right', '--count', 'HEAD...FETCH_HEAD']);
    const [ahead, behind] = counts.toString().trim().split(/\s+/).map(Number);
    if (ahead && behind) fail('本地和远程分支都有新提交。请先合并或变基，再同步。');
    if (behind) {
      await git(['merge', '--ff-only', '--no-autostash', 'FETCH_HEAD']);
      return { done: true as const, worktreeChanged: true };
    }
    if (ahead) await git(['push', '--', remote, 'HEAD:' + destination]);
  } else if (action === 'pull') {
    if (files.length) fail('请先处理当前更改再拉取');
    await git(['pull', '--ff-only', '--no-rebase', '--no-autostash', '--no-recurse-submodules', '--', remote, destination]);
  } else if (action === 'push') {
    await git(['push', '--', remote, 'HEAD:' + destination]);
  } else fail('不支持的 Git 操作');
}

export const projectGit: ProjectFiles['git'] = request => fileOperation('无法访问项目仓库，请检查目录和连接', async () => {
  const { target, folder, action } = request;
  if (typeof folder !== 'string') fail('无效的仓库目录');
  const run = () => withWorktree<GitResult>(target, folder, async git => {
    if (action === 'status') {
      const repo = folder ? await location(git, folder) : await probeRepository(target, git);
      if (!repo) return typeof target !== 'string' && await hasCache(target) ? { cache: true } : { uninitialized: true };
      const state = await status(git, repo, target, true);
      if (typeof target !== 'string') state.hasCache = await hasCache(target).catch(() => false);
      state.repositories = [...new Set([
        ...(request.discover === false ? [] : await subrepositories(target)),
        ...state.repositories.map(name => folder ? folder + '/' + name : name),
      ])].sort();
      return state;
    }
    if (action === 'diff') return diff(git, request);
    return await mutate(git, request) ?? { done: true };
  });
  // 项目保存后立即打开“更改”时，等正在进行的建仓完成再判断。
  return exclusive(run);
});
