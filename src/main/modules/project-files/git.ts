import { canDiscard, diffFileLimit, diffSizeError, type GitAction, type GitRequest, type GitResult, type GitState, type ProjectFiles } from '../../../shared/project-files';
import { digest, fileOperation, ProjectFileError, validateRelative } from './common';
import { initializeRepository } from './git-initialize';
import { timeline } from './git-timeline';
import { handleConflict } from './git-conflict';
import { listBranches, switchBranch } from './git-branches';
import { location, probeRepository, subrepositories, withWorktree, type Git } from './git-worktree';
import { modify } from './tree';
import { fullDiffContext, hasCache, openStore } from './version-store';
import { currentFile, exclusive } from './versions';
import { isActiveUpload } from '../ssh/directory';

const changed = '仓库或暂存内容已变化，请刷新后重新核对';
const fail = (message: string): never => { throw new ProjectFileError(message); };

// porcelain v2 的 X 和 Y 分别对应暂存区和工作区。保留同一文件的两条记录。
async function status(git: Git, { root, prefix, mergeHead }: Pick<GitState, 'root' | 'prefix' | 'mergeHead'>,
  target: GitRequest['target'], includeIgnored = false): Promise<GitState> {
  const raw = await git(['status', '--porcelain=v2', '--branch', '-z', '--no-renames', '--untracked-files=all',
    ...(includeIgnored ? ['--ignored=matching'] : [])]);
  const remoteList = await git(['remote']);
  const remotes = remoteList.toString().split(/\r?\n/).filter(Boolean);
  const state: GitState = {
    root, prefix, mergeHead, head: '', branch: '', files: [], index: '', outside: false, conflicts: false,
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
    if (conflict) {
      state.conflicts = true;
      staged.push(row);
    } else if (x !== '.') staged.push(fields[3], fields[4], fields[7], path);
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

type Mutation = Extract<GitRequest, { action: GitAction }>;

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

async function author(git: Git) {
  const config = (key: string) => git(['config', '--get', key]).then(value => value.toString().trim(), () => '');
  const name = await config('user.name');
  const email = await config('user.email');
  return ['-c', 'user.name=' + (name || 'Delepi'), '-c', 'user.email=' + (email || 'local@delepi.local')];
}

async function restoredChanges(git: Git) {
  // Git 在恢复本地修改时遇到冲突仍可能返回 0，此时没有 MERGE_HEAD。
  const conflicts = (await git(['ls-files', '--unmerged', '-z'])).length > 0;
  return { done: true as const, worktreeChanged: true, restored: true, conflicts };
}

async function mergeRevision(git: Git, files: GitState['files'], ahead: number, revision: string) {
  const tracked = files.filter(file => file.status !== 'U');
  const incoming = files.length ? new Set((await git(['diff', '--name-only', '-z', '--no-renames',
    '--no-ext-diff', 'HEAD...' + revision, '--'])).toString().split('\0')) : new Set<string>();
  const collision = files.find(file => file.status === 'U' && incoming.has(file.relative));
  if (collision) fail('传入版本存在同名文件，请先移动或重命名「' + collision.relative + '」');
  // 快进且涉及的文件互不重叠时，让 Git 直接保留原暂存区和工作区，无需储藏。
  const overlaps = tracked.some(file => incoming.has(file.relative));
  if (!ahead && !overlaps) {
    await git(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', revision]);
    return { done: true as const, worktreeChanged: true, merged: true };
  }
  const stash = tracked.length > 0;
  const identity = await author(git);
  try {
    // 同一文件的索引补丁可能无法重放，交给 Git 的三方合并处理并保留冲突各方。
    await git([...identity, '-c', 'stash.index=' + !overlaps, 'merge', '--ff', '--no-squash', '--commit',
      '--no-edit', stash ? '--autostash' : '--no-autostash', '--no-overwrite-ignore', '--no-stat', revision]);
    return stash ? restoredChanges(git) : { done: true as const, worktreeChanged: true, merged: true };
  } catch (error) {
    // 本机和 SSH 执行器都会把非零退出码转为异常。仅在确实进入合并且索引未解决时提示冲突。
    if ((await location(git, '')).mergeHead && (await git(['ls-files', '--unmerged', '-z'])).length) {
      return { done: true as const, worktreeChanged: true, conflicts: true };
    }
    throw error;
  }
}

async function restoreIndexOnCommit(git: Git, state: GitState) {
  if (!state.mergeHead) return [];
  const stash = (await git(['rev-parse', '--revs-only', 'MERGE_AUTOSTASH'])).toString().trim();
  if (!stash) return [];
  const original = (await git(['diff', '--name-only', '--no-renames', '-z', stash + '^1', stash + '^2', '--'])).toString().split('\0');
  const merged = new Set(state.files.filter(f => f.staged).map(f => f.relative));
  // 同路径时强行重放旧索引可能只留下储藏记录，无法在工作区继续解决冲突。
  return ['-c', 'stash.index=' + !original.some(name => merged.has(name))];
}

async function resolveRevision(git: Git, value: string) {
  if (typeof value !== 'string' || !value || /^-|[\s\0]/.test(value)) return fail('请输入一个分支名、标签或提交号');
  // 先解析为唯一的提交 ID，不把输入当成 Git 参数或命令行执行。
  const oid = await git(['rev-parse', '--verify', '--end-of-options', value + '^{commit}'])
    .then(out => out.toString().trim(), () => '');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) fail('找不到合并目标，请检查名称或先获取远程更新');
  return oid;
}

async function mutate(git: Git, request: Mutation) {
  const { expected, action, paths, message, remote } = request;
  const state = await status(git, await location(git, request.folder), request.target);
  const { branch, head, remotes, destination, files } = state;
  if (!expected || (['root', 'head', 'branch', 'index', 'remote', 'destination', 'mergeHead'] as const)
    .some(key => expected[key] !== state[key])) fail(changed);
  if (action === 'stage' || action === 'unstage' || action === 'restore') {
    if (!paths?.length || !Array.isArray(paths)) return fail('请选择要操作的文件');
    paths.forEach(validateRelative);
    if (action === 'restore') return discard(git, request, state, paths);
    if (action === 'stage' && files.some(f => f.status === 'C' && paths.includes(f.relative))) fail('请先解决所选文件的冲突');
    const available = new Set(files.filter(f => f.staged === (action === 'unstage')).map(f => f.relative));
    if (paths.some(path => !available.has(path))) fail(changed);
    const command = action === 'stage' ? ['add'] : ['reset', '-q'];
    await git([...command, '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(paths.join('\0') + '\0'));
    return;
  }
  if (action === 'commit') {
    if (state.outside) fail('仓库中有项目目录外的暂存内容，无法在此提交');
    if (state.mergeHead && state.prefix) fail('请在仓库根目录完成合并');
    // 所有冲突都选用当前版本时，暂存区可能与 HEAD 一致，但仍需完成合并提交。
    if (!branch || state.conflicts || (!state.mergeHead && !files.some(f => f.staged))) fail('请检查当前分支、冲突和暂存内容');
    if (message !== undefined && (typeof message !== 'string' || message.length > 500)) return fail('提交说明无效');
    const summary = message?.trim();
    if (!summary && !state.mergeHead) fail('请填写提交说明');
    await git([...await author(git), ...await restoreIndexOnCommit(git, state), 'commit', ...(summary ? ['-m', summary] : ['--no-edit'])]);
    if (state.mergeHead) return restoredChanges(git);
    return;
  }
  if (state.prefix) fail('请在仓库根目录操作');
  if (action === 'abortMerge') {
    if (!state.mergeHead) fail('当前没有正在进行的合并');
    await git(['-c', 'stash.index=true', 'merge', '--abort']);
    return restoredChanges(git);
  }
  if (state.mergeHead && action !== 'fetch') fail('请先完成或中止当前合并');
  if (action === 'merge') {
    if (!branch || !head || state.conflicts) fail('请检查当前分支和冲突状态');
    if (files.length && !expected.files?.length) fail('发现未提交的更改，请刷新后确认合并');
    let revision: string;
    if (request.revision !== undefined) {
      revision = await resolveRevision(git, request.revision);
    } else {
      if (!destination || !remote || remote !== state.remote) return fail('当前分支没有可用的上游');
      await git(['fetch', '--no-recurse-submodules', '--', remote, destination]);
      revision = await resolveRevision(git, 'FETCH_HEAD');
    }
    const counts = await git(['rev-list', '--left-right', '--count', 'HEAD...' + revision]);
    const [ahead, behind] = counts.toString().trim().split(/\s+/).map(Number);
    return behind ? mergeRevision(git, files, ahead, revision) : { done: true as const };
  }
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
  if (action === 'sync' || action === 'pull') {
    if (files.length) fail('请先处理未提交的更改，或选择“合并上游”');
    await git(['fetch', '--no-recurse-submodules', '--', remote, destination]);
    const counts = await git(['rev-list', '--left-right', '--count', 'HEAD...FETCH_HEAD']);
    const [ahead, behind] = counts.toString().trim().split(/\s+/).map(Number);
    if (ahead && behind) return { diverged: true as const, error: '当前分支和上游均有新提交，请先合并或变基。' };
    if (behind) {
      await git(['merge', '--ff-only', '--no-autostash', 'FETCH_HEAD']);
      return { done: true as const, worktreeChanged: true };
    }
    if (ahead && action === 'sync') await git(['push', '--', remote, 'HEAD:' + destination]);
  } else if (action === 'push') {
    await git(['push', '--', remote, 'HEAD:' + destination]);
  } else fail('不支持的 Git 操作');
}

export const projectGit: ProjectFiles['git'] = request => fileOperation('无法访问项目仓库，请检查目录和连接', async () => {
  const { target, folder, action } = request;
  if (typeof folder !== 'string') fail('无效的仓库目录');
  if ((action === 'timeline' || action === 'restoreSnapshot') && request.cache) {
    if (typeof target === 'string' || folder || request.root !== target.directory) fail(changed);
    return exclusive(async () => timeline((await openStore(target)).git, request));
  }
  const run = () => withWorktree<GitResult>(target, folder, async git => {
    if (action === 'init') {
      if (folder) return fail('请在项目目录建立仓库');
      return initializeRepository(git, target, request.confirmation);
    }
    if (action === 'timeline' || action === 'restoreSnapshot') return timeline(git, request);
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
    if (action === 'branches') {
      if ((await location(git, folder)).root !== request.root) fail(changed);
      return { branches: await listBranches(git) };
    }
    if (action === 'switchBranch' || action === 'createBranch') {
      return switchBranch(git, request, await status(git, await location(git, folder), target));
    }
    if (action === 'conflict' || action === 'resolve') {
      const state = await status(git, await location(git, folder), target);
      return handleConflict(git, request, state);
    }
    return await mutate(git, request) ?? { done: true };
  });
  // 项目保存后立即打开“更改”时，等正在进行的建仓完成再判断。
  return exclusive(run);
});
