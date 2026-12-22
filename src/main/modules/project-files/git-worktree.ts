import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Client } from 'ssh2';
import { PROJECT_REMOTE_TIMEOUT_MS, projectSsh } from '../../../shared/project-ssh';
import { withProjectClient } from '../ssh/client';
import { ProjectFileError, validateRelative } from './common';
import { checkMissingLocalRepo, gitAt, gitOutputLimit, isMissingRepository, type ProjectRoot } from './version-store';
import { checkRoot } from './root';

export type Git = (args: string[], input?: Buffer) => Promise<Buffer>;
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const skip = ['.git', 'node_modules', '.venv', '__pycache__', '.cache'];
class GitUnavailable extends ProjectFileError {}

function remoteCommand(client: Client, directory: string, folder: string) {
  const dir = directory === '~' || directory.startsWith('~/')
    ? '"$HOME"/' + quote(directory.slice(2)) : quote(directory);
  const enter = 'cd ' + dir + ' && ' + (folder
    ? 'base=$(pwd -P) && cd ' + quote('./' + folder) + ' && [ "$(pwd -P)" = "${base%/}/"' + quote(folder) + ' ] && ' : '');
  return (args: string[], input?: Buffer) => new Promise<Buffer>((resolve, reject) => {
    const env = 'LC_ALL=C GIT_LITERAL_PATHSPECS=1 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0';
    const command = enter + env + ' git --no-pager -c core.fsmonitor=false -c core.quotepath=false -c color.ui=false ';
    let expired = false;
    const deadline = setTimeout(() => {
      expired = true;
      reject(new ProjectFileError('远端 Git 未响应，请刷新后核对'));
    }, PROJECT_REMOTE_TIMEOUT_MS);
    client.exec(command + args.map(quote).join(' '), (error, channel) => {
      clearTimeout(deadline);
      if (error) return reject(error.message === 'Unable to exec'
        ? new GitUnavailable('该连接不支持远端 Git 命令')
        : new ProjectFileError('远端 Git 连接失败，请重试'));
      if (expired) return channel.close();
      const output: Buffer[] = [];
      const maxBuffer = gitOutputLimit(args);
      let size = 0, reason = '';
      const timer = setTimeout(() => {
        reject(new ProjectFileError('远端 Git 操作超时，请刷新后核对'));
        channel.close();
      }, PROJECT_REMOTE_TIMEOUT_MS);
      channel.stderr.on('data', chunk => { if (reason.length < 1024) reason += chunk.toString(); });
      channel.on('data', (chunk: Buffer) => {
        if ((size += chunk.length) <= maxBuffer) output.push(chunk);
        else { reject(new ProjectFileError('Git 输出过大，请缩小范围')); channel.close(); }
      });
      channel.once('error', reject);
      channel.once('close', (code: number) => {
        clearTimeout(timer);
        if (code === 127 || (args[0] === 'rev-parse' && /This service allows sftp connections only/i.test(reason + output[0]?.toString()))) {
          reject(new GitUnavailable('远端不支持 Git 命令'));
        } else if (code === 0 || (code === 1 && args[0] === 'diff' && args[1] === '--no-index')) resolve(Buffer.concat(output));
        else reject(new ProjectFileError(reason.trim().replace(/(https?:\/\/)[^\s/]+@/gi, '$1').slice(0, 420) || '远端 Git 命令失败'));
      });
      channel.end(input);
    });
  });
}

// 子仓库只能在项目目录内选择。命令和选项由主进程生成。
export async function withWorktree<T>(target: ProjectRoot, folder: string, run: (git: Git) => Promise<T>) {
  if (folder) validateRelative(folder);
  if (typeof target === 'string') {
    if (!path.isAbsolute(target)) throw new ProjectFileError('请指定项目目录');
    const base = await realpath(target);
    const dir = path.join(base, folder);
    if (path.relative(dir, await realpath(dir))) throw new ProjectFileError('仓库位置已变化');
    return run(gitAt(dir));
  }
  const ssh = projectSsh(target);
  if (!ssh) throw new ProjectFileError('远端项目目录无效');
  return withProjectClient(ssh, client => run(remoteCommand(client, ssh.directory, folder)));
}

export async function location(git: Git, folder: string) {
  // 与仓库定位共用一次 SSH 往返。没有进行中的合并时，--revs-only 不输出第三行。
  const [root, prefix, mergeHead] = (await git(['rev-parse', '--show-toplevel', '--show-prefix',
    '--revs-only', 'MERGE_HEAD'])).toString().split(/\r?\n/);
  if (!root || prefix === undefined) throw new ProjectFileError('找不到 Git 工作区');
  if (folder && prefix) throw new ProjectFileError('此目录没有独立的 Git 仓库');
  return { root, prefix, mergeHead: mergeHead || undefined };
}

// 只探测项目所在的仓库，不读取工作区文件，也不把连接失败当成空目录。
export async function probeRepository(target: ProjectRoot, git: Git) {
  try {
    return await location(git, '');
  } catch (error) {
    if (!isMissingRepository(error) && !(error instanceof GitUnavailable)) throw error;
    if (typeof target === 'string') await checkMissingLocalRepo(target);
    else {
      const problem = await checkRoot(target);
      if (problem) throw new ProjectFileError(problem.error);
    }
    return null;
  }
}

export async function subrepositories(target: ProjectRoot) {
  // 常见多仓库布局只扫描前两层，更深的目录可从项目树直接打开。
  if (typeof target !== 'string') return [];
  const pending = [''];
  const result: string[] = [];
  for (const folder of pending) {
    const rows = await readdir(path.join(target, folder), { withFileTypes: true }).catch(() => []);
    if (folder && rows.some(e => e.name === '.git' && (e.isDirectory() || e.isFile()))) result.push(folder);
    if (folder.includes('/')) continue;
    for (const item of rows) {
      if (pending.length >= 160) break;
      if (item.isDirectory() && !skip.includes(item.name)) pending.push(folder ? folder + '/' + item.name : item.name);
    }
  }
  return result;
}
