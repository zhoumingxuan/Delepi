import path from 'node:path';
import { diffFileLimit, diffSizeError, type GitConflict, type GitRequest, type GitResult, type GitState } from '../../../shared/project-files';
import { scanConflicts } from '../../../shared/git-conflicts';
import { digest, ProjectFileError, validateRelative } from './common';
import type { Git } from './git-worktree';
import { decode, saveText } from './text';
import { currentFile } from './versions';

type Request = Extract<GitRequest, { action: 'conflict' | 'resolve' }>;
const changed = '冲突或文件内容已变化，请重新打开后核对';

export async function handleConflict(git: Git, request: Request, state: GitState): Promise<GitResult> {
  const { folder, path: file, expected, target } = request;
  validateRelative(file);
  if (!expected || (['root', 'branch', 'head', 'index', 'mergeHead'] as const).some(k => expected[k] !== state[k]) ||
    !state.files.some(f => f.relative === file && f.status === 'C')) throw new ProjectFileError(changed);

  const unmerged = await git(['ls-files', '--unmerged', '-z', '--', file]);
  const stages = new Set<number>();
  for (const row of unmerged.toString().split('\0')) {
    if (!row) continue;
    const match = /^(100644|100755) [a-f0-9]+ ([123])\t(.+)$/.exec(row);
    if (!match || match[3] !== file) throw new ProjectFileError('此冲突涉及特殊文件，请在 Git 终端中处理');
    stages.add(Number(match[2]));
  }
  if (!stages.size) throw new ProjectFileError(changed);
  const relative = folder ? folder + '/' + file : file;
  let bytes: Buffer | undefined, hash = '', notice: string | undefined;
  try {
    bytes = await currentFile({ target, relative }, 'compare');
    hash = bytes ? digest(bytes) : 'missing';
  } catch (error) {
    if (!(error instanceof ProjectFileError) || error.message !== diffSizeError) throw error;
    // 大文件在仓库所在机器计算指纹，不通过 SSH 下载文件内容。
    hash = (await git(['hash-object', '--no-filters', '--', file])).toString().trim();
    notice = '文件超过 4 MB，请选择要保留的版本';
  }
  const conflict: GitConflict = {
    version: digest(Buffer.concat([unmerged, Buffer.from(hash)])),
    current: stages.has(2), incoming: stages.has(3),
  };
  if (bytes) {
    try {
      const decoded = decode(bytes);
      if (decoded.mixed || decoded.encoding === 'gb18030') notice = '当前编码或换行格式不支持逐行合并';
      else conflict.text = decoded.text;
    } catch {
      notice = '二进制文件无法逐行合并，请选择要保留的版本';
    }
  } else notice ??= '工作区中的文件已删除';
  if (notice) conflict.notice = notice;
  if (request.action === 'conflict') return { conflict };
  if (request.version !== conflict.version) throw new ProjectFileError(changed);

  const { choice, text } = request;
  if (choice === 'current' || choice === 'incoming') {
    // 不存在的索引版本代表该侧删除了文件，选择该侧即确认删除。
    if (!conflict[choice]) {
      await git(['rm', '-f', '--', file]);
      return { done: true, worktreeChanged: true };
    }
    await git(['checkout', choice === 'current' ? '--ours' : '--theirs', '--', file]);
  } else if (choice === 'result' || choice === 'working') {
    const result = choice === 'result' ? text : conflict.text;
    if (conflict.text === undefined || typeof result !== 'string' || result.length > diffFileLimit) {
      throw new ProjectFileError('无法保存此合并结果，请检查文件格式和大小');
    }
    const { blocks, incomplete } = scanConflicts(result);
    if (blocks.length || incomplete) throw new ProjectFileError('文件中仍有冲突标记，请处理后再暂存');
    if (result !== conflict.text) {
      const location = typeof target === 'string'
        ? { kind: 'local' as const, path: path.join(target, relative) }
        : { kind: 'ssh' as const, target, relative };
      const saved = await saveText(location, { text: result, version: hash });
      if ('error' in saved) throw new ProjectFileError(saved.error);
    }
  } else throw new ProjectFileError('请选择冲突处理方式');

  try {
    await git(['add', '--', file]);
  } catch {
    throw new ProjectFileError('合并结果已保留在工作区，暂存失败。请重新打开后核对');
  }
  return { done: true, worktreeChanged: true };
}
