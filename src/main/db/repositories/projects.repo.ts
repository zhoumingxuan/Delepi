import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Project } from '../../../shared/projects';
import { projectSsh } from '../../../shared/project-ssh';
import { getDb } from '../sqlite-adapter';
import { nowIso } from '../helpers';

const migrationKey = 'migration.workspace.projects.v1';
export class ProjectConfigError extends Error {}

function config(value: Project): Project {
  if (!value || typeof value.id !== 'string' || typeof value.name !== 'string' ||
      !value.name.trim() || typeof value.path !== 'string' || typeof value.isLocal !== 'boolean') {
    throw new ProjectConfigError('项目资料不完整');
  }
  if (value.id && !value.isLocal && !/^[\w-]{1,128}$/.test(value.id)) throw new ProjectConfigError('项目 ID 无效');
  const ssh = projectSsh(value.ssh);
  if (value.ssh != null && !ssh) throw new ProjectConfigError('项目 SSH 配置无效');
  return { id: value.id, name: value.name, path: value.path, isLocal: value.isLocal, ssh };
}

function insert(db: Database.Database, project: Project) {
  const now = nowIso();
  db.prepare(`
    INSERT INTO projects (id, name, path, is_local, ssh_json, aes_key, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(project.id, project.name, project.path, Number(project.isLocal), project.ssh ? JSON.stringify(project.ssh) : null,
    randomBytes(32), now, now);
}

// 提交与迁移标记在同一事务内。即使提交后客户端来不及清除旧数据，也不会重新绑定或重建密钥。
function migrateProjects(db: Database.Database, legacy: string) {
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(migrationKey)) return;
    const items: unknown = JSON.parse(legacy);
    if (!Array.isArray(items)) throw new ProjectConfigError('旧项目列表无效');
    const bind = db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?');
    for (const item of items) {
      // 旧版未记录项目类型，迁移时按当时的 SSH 开关状态补齐。
      const project = config({ ...item, isLocal: item?.isLocal ?? (item?.ssh == null) });
      if (!project.id || !Array.isArray(item.ids) || item.ids.some((id: unknown) => typeof id !== 'string')) {
        throw new ProjectConfigError('旧项目的会话归属无效');
      }
      insert(db, project);
      // 已删除的会话不会重新创建。旧列表若有重复归属，保持原来最后一个项目生效的规则。
      for (const id of item.ids) bind.run(project.id, id);
    }
    db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, 'true', ?)").run(migrationKey, nowIso());
  })();
}

type Row = { id: string; name: string; path: string; is_local: number; ssh_json: string | null };
function toConfig(row: Row): Project {
  return config({
    id: row.id, name: row.name, path: row.path, isLocal: row.is_local === 1,
    ssh: row.ssh_json ? JSON.parse(row.ssh_json) : undefined,
  });
}

export function getProjectById(id: string): Project | undefined {
  const row = getDb().prepare('SELECT id, name, path, is_local, ssh_json FROM projects WHERE id = ?').get(id) as Row | undefined;
  return row && toConfig(row);
}

export function loadProjects(legacy: string | null): Project[] {
  const db = getDb();
  if (legacy !== null) migrateProjects(db, legacy);
  const rows = db.prepare('SELECT id, name, path, is_local, ssh_json FROM projects ORDER BY rowid').all() as Row[];
  return rows.map(toConfig);
}

export function saveProject(value: Project) {
  const db = getDb();
  const project = config(value);
  return db.transaction(() => {
    const { id, name, path, isLocal, ssh } = project;
    if (db.prepare('SELECT 1 FROM projects WHERE name = ? AND id <> ?').get(name, id)) {
      throw new ProjectConfigError('已有同名项目');
    }
    if (!id) {
      project.id = randomUUID();
      insert(db, project);
      return { project };
    }
    const previous = getProjectById(id);
    if (!previous) throw new ProjectConfigError('项目已被删除');
    db.prepare('UPDATE projects SET name = ?, path = ?, is_local = ?, ssh_json = ?, updated_at = ? WHERE id = ?')
      .run(name, path, Number(isLocal), ssh ? JSON.stringify(ssh) : null, nowIso(), id);
    return { project, previous: previous.ssh };
  })();
}

export function assignProject(conversationId: string, projectId: string) {
  const db = getDb();
  db.transaction(() => {
    if (projectId && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) {
      throw new ProjectConfigError('项目已被删除');
    }
    const result = db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(projectId || null, conversationId);
    if (!result.changes) throw new ProjectConfigError('对话已被删除');
  })();
}

export function removeProject(id: string) {
  const db = getDb();
  return db.transaction(() => {
    const previous = getProjectById(id);
    // 旧数据库可能未开启外键。删除项目时保留对话及其消息。
    db.prepare('UPDATE conversations SET project_id = NULL WHERE project_id = ?').run(id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return previous?.ssh;
  })();
}
