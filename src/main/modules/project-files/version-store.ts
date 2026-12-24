import { execFile } from 'node:child_process';
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setupEnvironment } from 'dugite/build/lib/git-environment';
import { app } from '../task-server/desktop';
import { PROJECT_REMOTE_TIMEOUT_MS, projectSsh, targetKey } from '../../../shared/project-ssh';
import { diffFileLimit, type VersionSource } from '../../../shared/project-files';
import { resolveClientBinDir } from '../../utils/storage-paths';
import { bundledRuntimePath } from '../update/bundled-runtime';
import { digest, ProjectFileError } from './common';

export type ProjectRoot = VersionSource['target'];

// 每个字节最多产生一行，此上下文可覆盖上限内的整个文件。
export const fullDiffContext = '--unified=' + diffFileLimit;

// 每侧至多 4 MiB，最坏情况下每个字节都是换行，补丁还需行前缀和文件头。
export function gitOutputLimit(args: string[]) {
  return args[0] === 'diff' && (args[1] === fullDiffContext || args[2] === fullDiffContext)
    ? 4 * diffFileLimit + 64 * 1024 : 8 * 1024 * 1024;
}

export class MissingRepository extends ProjectFileError {
  constructor(remote: boolean) {
    super(remote ? '此远端项目还没有本机版本缓存' : '请先在“更改”中建立 Git 仓库');
  }
}

export const isMissingRepository = (error: unknown) =>
  error instanceof ProjectFileError && /^fatal: not a git repository \(or any (?:of the )?parent/i.test(error.message);

async function exists(name: string) {
  try { await lstat(name); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function checkMissingLocalRepo(cwd: string) {
  if (await exists(path.join(cwd, '.git'))) {
    throw new ProjectFileError('无法读取已有的 .git，请检查仓库和访问权限');
  }
}

function cacheDir(target: Exclude<ProjectRoot, string>) {
  const ssh = projectSsh(target);
  if (!ssh) throw new ProjectFileError('请检查远端项目目录');
  const key = targetKey({ kind: 'ssh', projectId: '', ssh });
  return path.join(resolveClientBinDir(), 'project-git', digest(Buffer.from(key)) + '.git');
}

export async function hasCache(target: Exclude<ProjectRoot, string>) {
  const cwd = cacheDir(target);
  if (await exists(path.join(cwd, 'HEAD'))) return true;
  if (await exists(path.join(cwd, 'objects'))) throw new ProjectFileError('本机 Git 缓存不完整，请检查仓库');
  return false;
}

export function gitAt(cwd: string, signal?: AbortSignal) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const { gitLocation, env } = setupEnvironment({
    LOCAL_GIT_DIRECTORY: app.isPackaged ? bundledRuntimePath('git') : path.resolve('node_modules/dugite/git'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C',
  }, base);
  return (args: string[], input?: Buffer, index?: string) => new Promise<Buffer>((resolve, reject) => {
    const child = execFile(gitLocation, ['--no-pager', '-c', 'core.quotepath=false',
      '-c', 'core.fsmonitor=false', '-c', 'color.ui=false', ...args], {
      cwd, env: index ? { ...env, GIT_INDEX_FILE: index } : env,
      signal, windowsHide: true,
      timeout: ['fetch', 'pull', 'push'].includes(args[0]) ? PROJECT_REMOTE_TIMEOUT_MS : 20_000,
      maxBuffer: gitOutputLimit(args), encoding: 'buffer',
    }, (error, stdout, stderr) => {
      if (!error || (error.code === 1 && args[0] === 'diff' && args[1] === '--no-index')) return resolve(stdout);
      const reason = stderr.toString().trim();
      reject(new ProjectFileError(signal?.aborted ? '已取消' :
        error.code === 'ENOENT' ? '未找到内置 Git 或项目目录' :
          reason.replace(/(https?:\/\/)[^\s/]+@/gi, '$1').slice(0, 420) || 'Git 操作未完成，请刷新后重试'));
    });
    child.stdin?.on('error', () => {}).end(input);
  });
}

export async function openStore(target: ProjectRoot, create = false, signal?: AbortSignal) {
  const remote = typeof target !== 'string';
  let cwd: string;
  if (remote) {
    cwd = cacheDir(target);
    if (!await hasCache(target)) {
      if (!create) throw new MissingRepository(true);
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      await gitAt(cwd, signal)(['init', '--initial-branch=main', '--bare']);
    }
  } else {
    if (!path.isAbsolute(target)) throw new ProjectFileError('请设置本机项目目录');
    cwd = await realpath(target);
  }
  const git = gitAt(cwd, signal);
  const text = async (...args: string[]) => (await git(args)).toString().trimEnd();
  let prefix = '';
  try {
    prefix = await text('rev-parse', '--show-prefix');
    if (remote && await text('rev-parse', '--is-bare-repository') !== 'true') throw new ProjectFileError('本机 Git 缓存无效');
  } catch (error) {
    if (remote || !isMissingRepository(error)) throw error;
    await checkMissingLocalRepo(cwd);
    if (!create) throw new MissingRepository(false);
    await git(['init', '--initial-branch=main']);
    prefix = '';
  }
  const head = (await text('rev-parse', '--revs-only', 'HEAD')).trim();
  const history = async (file: string) => {
    if (!head) return [];
    const rows = await text('log', '-30', '--format=%H%x09%at%x09%s', head, '--', file);
    return rows ? rows.split('\n').map(row => {
      const [id, time, ...message] = row.split('\t');
      return { id, time: Number(time) * 1000, message: message.join(' ') };
    }) : [];
  };
  async function read(file: string, oid: string, limit?: number) {
    if (!oid) return;
    const row = await text('ls-tree', '-lz', oid, '--', file);
    if (!row) return;
    const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t/.exec(row);
    if (!match) throw new ProjectFileError('仅支持对比普通文件');
    // undefined 表示该版本没有文件，null 表示文件存在但超过对比上限。
    if (limit !== undefined && Number(match[2]) > limit) return null;
    return git(['cat-file', 'blob', match[1]]);
  }

  // 用独立的临时索引生成提交，只包含用户确认的文件。更新分支时同时核对原 HEAD。
  async function saveMany(files: string[], message: string, readFile: (file: string) => Promise<Buffer | undefined>) {
    const dir = await text('rev-parse', '--absolute-git-dir');
    const index = path.join(dir, 'delepi-' + randomUUID());
    const paths = Buffer.from(files.join('\0') + '\0');
    const pathspec = ['--pathspec-from-file=-', '--pathspec-file-nul'];
    const checkStaged = async () => {
      const staged = new Set((await git(['diff', '--cached', '--no-renames', '--name-only', '-z'])).toString().split('\0'));
      const conflict = files.find(file => staged.has(prefix + file));
      if (conflict) throw new ProjectFileError(conflict + ' 已有暂存修改，请先在原仓库处理');
    };
    if (!remote) await checkStaged();
    try {
      if (head) await git(['read-tree', head], undefined, index);
      if (!remote) {
        await git(['add', ...pathspec], paths, index);
        const staged = (await git(['diff', '--cached', '--no-renames', '--name-only', '-z'], undefined, index))
          .toString().split('\0').filter(Boolean);
        const selected = new Set(files.map(file => prefix + file));
        if (staged.length !== selected.size || staged.some(file => !selected.has(file))) {
          throw new ProjectFileError('文件已变化，请刷新后重新核对');
        }
      }
      for (const file of files) {
        const bytes = await readFile(file);
        if (!remote) {
          const entry = (await git(['ls-files', '--stage', '-z', '--', file], undefined, index)).toString();
          const oid = bytes && (await git(['hash-object', '--path=' + file, '--stdin'], bytes)).toString().trim();
          if (oid ? !/^100(?:644|755) /.test(entry) || !entry.endsWith(' ' + oid + ' 0\t' + file + '\0') : !!entry) {
            throw new ProjectFileError(file + ' 文件已变化，请刷新后重新核对');
          }
        } else if (bytes) {
          const oid = (await git(['hash-object', '-w', '--stdin'], bytes)).toString().trim();
          await git(['update-index', '--add', '--cacheinfo', '100644', oid, file], undefined, index);
        } else {
          await git(['update-index', '-z', '--index-info'], Buffer.from('0 ' + '0'.repeat(head.length) + '\t' + file + '\0'), index);
        }
      }
      const tree = (await git(['write-tree'], undefined, index)).toString().trim();
      if (head && tree === await text('rev-parse', 'HEAD^{tree}')) throw new ProjectFileError('内容未变，无需重复提交');
      const author = await text('config', '--get', 'user.name').catch(() => '');
      const email = await text('config', '--get', 'user.email').catch(() => '');
      const id = await text('-c', 'user.name=' + (author || 'Delepi'), '-c', 'user.email=' + (email || 'local@delepi.local'),
        'commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message);
      if (!remote) await checkStaged();
      await git(['update-ref', '-m', 'commit: ' + message, 'HEAD', id, head || '0'.repeat(id.length)]);
      if (!remote) await git(['reset', '-q', id, ...pathspec], paths);
      return id;
    } finally {
      await unlink(index).catch(() => {});
    }
  }
  const save = (file: string, bytes: Buffer | undefined, message: string) =>
    saveMany([file], message, async () => bytes);
  return { git, text, cwd, head, history, read, save, saveMany };
}

export type Store = Awaited<ReturnType<typeof openStore>>;
