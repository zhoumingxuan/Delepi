import type { GitBranch, GitRequest, GitResult, GitState } from '../../../shared/project-files';
import { ProjectFileError } from './common';
import type { Git } from './git-worktree';

type BranchRequest = Extract<GitRequest, { action: 'switchBranch' | 'createBranch' }>;
const localRefs = 'refs/heads/';
const remoteRefs = 'refs/remotes/';

async function readBranches(git: Git, ...refs: string[]): Promise<GitBranch[]> {
  const output = await git(['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', ...refs]);
  const branches: GitBranch[] = [];
  for (const line of output.toString().split(/\r?\n/)) {
    const [ref, oid, symbolic] = line.split('\t');
    if (!oid || symbolic || ref.endsWith('/HEAD')) continue;
    const remote = ref.startsWith(remoteRefs);
    branches.push({ name: ref.slice(remote ? remoteRefs.length : localRefs.length), remote, oid });
  }
  return branches;
}

export function listBranches(git: Git): Promise<GitBranch[]> {
  return readBranches(git, localRefs, remoteRefs);
}

export async function switchBranch(git: Git, request: BranchRequest, state: GitState): Promise<GitResult> {
  const { action, name, remoteBranch = false, oid, expected } = request;
  if (!expected || (['root', 'branch', 'head', 'index', 'mergeHead'] as const).some(key => expected[key] !== state[key])) {
    throw new ProjectFileError('仓库状态已变化，请刷新后重试');
  }
  if (state.prefix) throw new ProjectFileError('请在仓库根目录操作分支');
  if (state.mergeHead || state.conflicts) throw new ProjectFileError('请先解决冲突并完成合并，或中止合并');
  if (typeof name !== 'string' || !name || name.startsWith('-') || name.includes('\0') || typeof remoteBranch !== 'boolean') {
    throw new ProjectFileError('分支名称无效');
  }

  // 交由 Git 保留可带到目标分支的修改，明确禁止默认覆盖被忽略的同名文件。
  const args = ['switch', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules'];
  if (action === 'createBranch') {
    if (!state.head) throw new ProjectFileError('请先完成首次提交，再创建分支');
    if (remoteBranch || name.includes('@{') || name.startsWith('refs/') || ['@', 'HEAD', 'MERGE_HEAD', 'MERGE_AUTOSTASH', 'FETCH_HEAD'].includes(name)) {
      throw new ProjectFileError('分支名称无效');
    }
    args.push('--no-track', '-c', name, state.head);
  } else {
    const ref = (remoteBranch ? remoteRefs : localRefs) + name;
    const matches = await readBranches(git, ref);
    if (!matches.some(item => item.name === name && item.remote === remoteBranch && item.oid === oid)) {
      throw new ProjectFileError('目标分支已更新或删除，请重新选择');
    }
    // --track 按远程仓库的 refspec 推导本地名称，同名分支已存在时 Git 会拒绝创建。
    if (remoteBranch) args.push('--track', ref);
    else args.push('--', name);
  }
  try {
    await git(args);
  } catch (error) {
    if (!(error instanceof ProjectFileError)) throw error;
    if (/would be (overwritten|removed)|not uptodate/i.test(error.message)) {
      throw new ProjectFileError('切换会覆盖工作区文件，请先提交修改或移走同名文件');
    }
    if (/already exists/i.test(error.message)) {
      throw new ProjectFileError(remoteBranch ? '本地已有同名分支，请从本地分支列表切换' : '分支已存在，请换个名称');
    }
    if (/not a valid branch name/i.test(error.message)) throw new ProjectFileError('分支名称无效');
    if (/already (used by worktree|checked out)/i.test(error.message)) throw new ProjectFileError('该分支已在其他工作区检出');
    throw error;
  }
  return { done: true, worktreeChanged: true };
}
