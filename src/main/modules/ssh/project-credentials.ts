import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getDb, getDbPath, loadProjects, ProjectConfigError, removeProject, saveProject } from '../../db';
import type { Project } from '../../../shared/projects';
import { projectSsh, type ProjectSsh, type SshCredentials } from '../../../shared/project-ssh';
import { loginCredentials } from './credentials';

const root = () => path.join(path.dirname(getDbPath()), 'project-credentials');

function directory(id: string) {
  if (!/^[\w-]{1,128}$/.test(id)) throw new ProjectConfigError('项目 ID 无效');
  return path.join(root(), id);
}

export function projectSshFile(id: string) {
  return path.join(directory(id), 'ssh.json');
}

function connectionInfo(ssh: ProjectSsh, credentials: SshCredentials) {
  const login = credentials.type === 'password'
    ? { password: credentials.password }
    : { privateKey: credentials.privateKey, passphrase: credentials.passphrase };
  return JSON.stringify({ ...ssh, ...login }, null, 2);
}

function replaceFile(file: string, contents?: string) {
  if (contents === undefined) return rmSync(file, { force: true });
  const temp = file + '.tmp';
  try {
    writeFileSync(temp, contents, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// 仅替换 SSH 文件。切回本机时保留项目目录及其他凭据。
function syncFile(project: Project, credentials?: SshCredentials) {
  const dir = directory(project.id);
  const file = projectSshFile(project.id);
  const contents = !project.isLocal && project.ssh && credentials
    ? connectionInfo(project.ssh, credentials) : undefined;
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const previous = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    if (previous !== contents) replaceFile(file, contents);
    return () => {
      if (previous !== contents) replaceFile(file, previous);
      if (created) rmdirSync(dir);
    };
  } catch (error) {
    if (created) rmdirSync(dir);
    throw error;
  }
}

// 凭据读取需要等待系统密钥库，按提交顺序处理，避免旧配置覆盖后一次保存或删除。
let pending = Promise.resolve();
function ordered<T>(run: () => T | Promise<T>): Promise<T> {
  const result = pending.then(run);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

// 目录改名后进程可能退出。依据已提交的项目记录恢复目录，或继续清理已删除的项目。
function finishRemoval(id: string, restore = false) {
  const dir = directory(id);
  const removed = dir + '.removed';
  try {
    if (restore && !existsSync(dir)) renameSync(removed, dir);
    else rmSync(removed, { recursive: true, force: true });
  } catch {
    console.warn('[projects] 项目凭据目录待下次加载时清理', id);
  }
}

export function loadWorkspaceProjects(legacy: string | null) {
  return ordered(async () => {
    const projects = loadProjects(legacy);
    if (existsSync(root())) {
      for (const name of readdirSync(root())) {
        const id = /^([\w-]{1,128})\.removed$/.exec(name)?.[1];
        if (id) finishRemoval(id, projects.some(project => project.id === id));
      }
    }
    for (const project of projects) {
      try {
        const temp = projectSshFile(project.id) + '.tmp';
        if (existsSync(temp)) rmSync(temp);
        const ssh = !project.isLocal && project.ssh;
        if (ssh) {
          // 系统密钥库暂不可用时不能把读取失败当作切回本机，清掉已保存的文件。
          const login = await loginCredentials(ssh);
          syncFile(project, login);
        } else {
          syncFile(project);
        }
      } catch {
        // 单个旧项目缺少登录凭据时，仍允许用户打开项目设置并重新保存。
        console.warn('[projects] 无法同步项目凭据', project.id);
      }
    }
    return projects;
  });
}

export function saveWorkspaceProject(value: Project) {
  return ordered(async () => {
    const ssh = value.isLocal ? undefined : projectSsh(value.ssh);
    let credentials: SshCredentials | undefined;
    if (ssh) {
      try { credentials = await loginCredentials(ssh); }
      catch { throw new ProjectConfigError('无法读取 SSH 凭据，请重新填写登录信息。'); }
    }
    // 文件写入失败时回滚 SQLite。若最后提交失败，则还原原文件。
    let undo: (() => void) | undefined;
    try {
      return getDb().transaction(() => {
        const saved = saveProject(value.isLocal ? { ...value, ssh: undefined } : value);
        undo = syncFile(saved.project, credentials);
        return saved;
      })();
    } catch (error) {
      undo?.();
      throw error;
    }
  });
}

export function removeWorkspaceProject(id: string) {
  return ordered(() => {
    const dir = directory(id);
    const removed = dir + '.removed';
    let moved = false;
    let previous;
    try {
      previous = getDb().transaction(() => {
        const ssh = removeProject(id);
        if (existsSync(dir)) {
          renameSync(dir, removed);
          moved = true;
        }
        return ssh;
      })();
    } catch (error) {
      if (moved) renameSync(removed, dir);
      throw error;
    }
    if (moved) finishRemoval(id);
    return previous;
  });
}
