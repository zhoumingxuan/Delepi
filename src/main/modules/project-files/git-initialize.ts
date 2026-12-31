import { lstat, mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitResult } from '../../../shared/project-files';
import { canonicalProjectRoot, withProjectSftp } from '../ssh/client';
import { digest, ProjectFileError } from './common';
import { probeRepository, type Git } from './git-worktree';
import { cacheDir, checkMissingLocalRepo, gitAt, hasCache, type ProjectRoot } from './version-store';

const extensions = [
  'txt text md mdx markdown rst adoc org tex bib csv tsv srt vtt diff patch',
  'ts tsx js jsx mts cts mjs cjs vue svelte astro html htm css scss sass less graphql gql',
  'py pyi pyx ipynb java kt kts scala groovy go rs rb php cs fs fsx vb swift dart lua r jl ex exs',
  'c h cc hh cpp hpp cxx hxx m mm asm s cu zig proto sql sh bash zsh fish bat cmd ps1 psm1',
  'json jsonc jsonl yaml yml toml xml ini conf config properties cfg lock mod sum gradle cmake',
  'csproj fsproj sln targets props tf hcl prisma',
].join(' ').split(' ');
const names = [
  '.gitignore', '.gitattributes', '.gitmodules', '.editorconfig', '.dockerignore', '.prettierrc',
  'README', 'LICENSE', 'NOTICE', 'CHANGELOG', 'Makefile', 'Dockerfile', 'Containerfile', 'Jenkinsfile',
  'Gemfile', 'Procfile', 'CMakeLists.txt', 'go.work', '.env.example',
];
export const excludedFolders = [
  '.git', '.svn', '.hg', '.ssh', '.aws', '.gnupg', '.idea', '.cache', '.venv', 'venv', '__pycache__',
  'node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.gradle',
];
// Git 规则按文件名匹配。目录必须先放行，最后再剪除整棵依赖和产物目录。
const defaults = [
  '# Delepi — 按文件名保留常用文本和源码。新增类型可在下方追加 !*.扩展名',
  '*', '!*/', ...extensions.map(ext => '!*.' + ext), '!*.MD', '!*.TXT', ...names.map(name => '!' + name),
  '', '# 依赖、构建产物及本机凭据', ...excludedFolders.map(folder => folder + '/'),
  '*.min.js', '*.min.css', '*.local.*', '.env', '.env.*', '!.env.example',
  'credentials.json', 'service-account*.json', 'id_rsa*', 'id_ed25519*', '',
].join('\n');

async function ignoreExists(root: string) {
  const stat = await lstat(path.join(root, '.gitignore')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && !stat.isFile()) throw new ProjectFileError('.gitignore 不是普通文件，请先检查目录');
  return !!stat;
}

// 先在新目录准备完整仓库，随后一次移入目标。只清理本次创建的临时目录。
async function createRepository(destination: string, cache: boolean, keepIgnore: boolean) {
  const base = cache ? path.dirname(destination) : destination;
  if (cache) await mkdir(base, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(path.join(base, '.delepi-init-'));
  const ignore = path.join(cache ? temp : base, '.gitignore');
  let created = false;
  try {
    await gitAt(temp)(['init', '--initial-branch=main', ...(cache ? ['--bare'] : [])]);
    if (!cache) await checkMissingLocalRepo(base);
    if (!keepIgnore) {
      await writeFile(ignore, defaults, { flag: 'wx' });
      created = true;
    }
    await rename(cache ? temp : path.join(temp, '.git'), cache ? destination : path.join(base, '.git'));
  } catch (error) {
    if (created && !cache) await unlink(ignore).catch(() => {});
    throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function initializeRepository(git: Git, target: ProjectRoot, confirmation?: string): Promise<GitResult> {
  if (await probeRepository(target, git) || (typeof target !== 'string' && await hasCache(target))) {
    if (confirmation !== undefined) throw new ProjectFileError('目录已有仓库，请刷新后核对');
    return { done: true };
  }
  const cache = typeof target !== 'string';
  const [root, home] = cache
    ? await withProjectSftp(target, async sftp => [
      await canonicalProjectRoot(sftp, target.directory), await promisify(sftp.realpath.bind(sftp))('.'),
    ])
    : [await realpath(target), await realpath(homedir())];
  const paths = cache ? path.posix : path;
  if (!paths.isAbsolute(root) || paths.dirname(root) === root || !paths.relative(home, root)) {
    throw new ProjectFileError('请选用具体的项目文件夹，不能在根目录或用户主目录建立仓库');
  }
  const keepIgnore = !cache && await ignoreExists(root);
  const key = digest(Buffer.from(JSON.stringify([target, root, keepIgnore])));
  if (confirmation === undefined) return { initialization: { root, keepIgnore, confirmation: key } };
  if (confirmation !== key) throw new ProjectFileError('项目目录或忽略规则已变化，请重新确认');
  await createRepository(cache ? cacheDir(target) : root, cache, keepIgnore);
  return { done: true };
}
