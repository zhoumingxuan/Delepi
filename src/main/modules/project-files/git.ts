import type { GitRequest, GitResult, GitState, ProjectFiles } from '../../../shared/project-files';
import { digest, fileOperation, ProjectFileError, validateRelative } from './common';
import { subrepositories, withWorktree, type Git } from './git-worktree';
import { compare, currentFile, exclusive } from './versions';

const changed = '仓库或暂存内容已变化，请刷新后重新核对';
const fail = (message: string): never => { throw new ProjectFileError(message); };

async function location(git: Git, folder: string) {
  const [root, prefix] = (await git(['rev-parse', '--show-toplevel', '--show-prefix'])).toString().split(/\r?\n/);
  if (!root || prefix === undefined) fail('找不到 Git 工作区');
  if (folder && prefix) fail('此目录没有独立的 Git 仓库');
  return { root, prefix };
}

// porcelain v2 的 X 和 Y 分别对应暂存区和工作区。保留同一文件的两条记录。
async function status(git: Git, folder: string): Promise<GitState> {
  const { root, prefix } = await location(git, folder);
  const [raw, remoteList] = await Promise.all([
    git(['status', '--porcelain=v2', '--branch', '-z', '--no-renames', '--untracked-files=all']),
    git(['remote']),
  ]);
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
    const untracked = row.startsWith('? ');
    const conflict = row.startsWith('u ');
    const fields = row.split(' ');
    const path = untracked ? row.slice(2) : fields.slice(conflict ? 10 : 8).join(' ');
    if (!path || !['?', '1', 'u'].includes(row[0])) fail('无法识别 Git 更改');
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

async function diff(git: Git, request: Extract<GitRequest, { action: 'diff' }>) {
  const { folder, target, file, root } = request;
  if ((await location(git, folder)).root !== root) fail(changed);
  validateRelative(file.relative);
  if (file.status === 'U') {
    const relative = folder ? folder + '/' + file.relative : file.relative;
    return compare(file.relative, undefined, await currentFile({ target, relative }));
  }
  const bytes = await git(['diff', ...(file.staged ? ['--cached'] : []), '--relative', '--no-color',
    '--no-ext-diff', '--no-textconv', '--no-renames', '--', file.relative]);
  const patch = bytes.toString();
  if (!patch) return { notice: '未发现差异，请刷新更改列表' };
  if (/^Binary files /m.test(patch)) return { notice: '二进制文件已更改，暂不支持逐行比较' };
  if (bytes.length > 1024 * 1024) return { notice: '差异较大，无法显示完整对比' };
  return { patch };
}

type Mutation = Extract<GitRequest, { expected: unknown }>;

async function mutate(git: Git, request: Mutation) {
  const { expected, action, paths, message, remote } = request;
  const state = await status(git, request.folder);
  const { branch, head, remotes, destination, files } = state;
  if (!expected || (['root', 'head', 'branch', 'index', 'remote', 'destination'] as const)
    .some(key => expected[key] !== state[key])) fail(changed);
  if (action === 'stage' || action === 'unstage' || action === 'restore') {
    const available = new Set(files.filter(f => f.staged === (action === 'unstage') &&
      (action !== 'restore' || f.status === 'M' || f.status === 'D')).map(f => f.relative));
    if (!paths?.length || !Array.isArray(paths)) return fail('请选择要操作的文件');
    for (const path of paths) {
      validateRelative(path);
      if (!available.has(path)) fail(changed);
    }
    if (action === 'restore') {
      // 在确认框显示期间，任务或外部编辑器可能又改写了文件。
      const snapshot = await git(['diff', '--binary', '--no-textconv', '--no-ext-diff', '--no-renames', '--', ...paths]);
      const restoreVersion = digest(snapshot);
      if (!request.restoreVersion) return { restoreVersion };
      if (request.restoreVersion !== restoreVersion) fail('待还原的内容已变化，请重新核对');
    }
    const command = action === 'stage' ? ['add'] : action === 'restore' ? ['restore', '--worktree'] : ['reset', '-q'];
    await git([...command, '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(paths.join('\0') + '\0'));
    return;
  }
  if (action === 'commit') {
    if (state.outside) fail('仓库中有项目目录外的暂存内容，无法在此提交');
    if (!branch || state.conflicts || !files.some(f => f.staged)) fail('请检查当前分支、冲突和暂存内容');
    if (typeof message !== 'string' || !message.trim() || message.length > 500) return fail('请填写提交说明');
    const identity = await Promise.all(['user.name', 'user.email'].map(key =>
      git(['config', '--get', key]).then(value => value.toString().trim(), () => '')));
    await git(['-c', 'user.name=' + (identity[0] || 'Delepi'), '-c', 'user.email=' + (identity[1] || 'local@delepi.local'),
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
  if (action === 'pull') {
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
      try {
        const state = await status(git, folder);
        state.repositories = [...new Set([
          ...await subrepositories(target),
          ...state.repositories.map(name => folder ? folder + '/' + name : name),
        ])].sort();
        return state;
      } catch (error) {
        if (!folder && typeof target !== 'string' && error instanceof ProjectFileError &&
            /not a git repository|远端未安装 Git|不支持远端 Git 命令/.test(error.message)) return { cache: true };
        throw error;
      }
    }
    if (action === 'diff') return diff(git, request);
    return await mutate(git, request) ?? { done: true };
  });
  return action === 'status' || action === 'diff' ? run() : exclusive(target, run);
});
