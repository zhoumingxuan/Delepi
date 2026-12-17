import type Database from 'better-sqlite3';

// 与 schema.sql 同步。完整保留未知字段、原始 ID、空值及列表顺序。
export const MODEL_PROFILES_DDL = `CREATE TABLE IF NOT EXISTS model_profiles (
    id TEXT PRIMARY KEY NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    value_json TEXT NOT NULL CHECK (json_valid(value_json) AND json_type(value_json) = 'object' AND json_extract(value_json, '$.id') IS id)
);`;

type DB = Database.Database;
type Row = { id: string; position: number; value_json: string };

function rowsOf(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error('方案数据格式错误，已保留原记录');
  const seen = new Set<string>();
  return value.map((profile, position) => {
    if (!profile || typeof profile.id !== 'string' || !profile.id.trim() || seen.has(profile.id)) {
      throw new Error('方案 ID 缺失或重复，已保留原记录');
    }
    seen.add(profile.id);
    return { id: profile.id, position, value_json: JSON.stringify(profile) };
  });
}

function rows(db: DB) {
  return db.prepare('SELECT id, position, value_json FROM model_profiles ORDER BY position, id').all() as Row[];
}

export function readModelProfiles(db: DB, legacy?: unknown) {
  // 迁移失败时仍允许查看完整的旧列表。拒绝不完整或有歧义的 ID，避免绑定到错误的方案。
  if (legacy !== undefined) {
    try {
      return rowsOf(legacy).map(row => JSON.parse(row.value_json));
    } catch {
      return [];
    }
  }
  return rows(db).map(row => JSON.parse(row.value_json));
}

function replaceRows(db: DB, next: Row[]) {
  const previous = new Map(rows(db).map(row => [row.id, row]));
  const write = db.prepare(`
    INSERT INTO model_profiles (id, position, value_json) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET position=excluded.position, value_json=excluded.value_json
  `);
  for (const item of next) {
    const old = previous.get(item.id);
    if (old?.position !== item.position || old.value_json !== item.value_json) {
      write.run(item.id, item.position, item.value_json);
    }
    previous.delete(item.id);
  }
  const remove = db.prepare('DELETE FROM model_profiles WHERE id=?');
  for (const id of previous.keys()) remove.run(id);
}

// SAVEPOINT 允许调用方已有事务。迁移和日常保存均不可出现部分写入。
function atomic(db: DB, body: () => void) {
  db.exec('SAVEPOINT profile_storage');
  try {
    body();
    db.exec('RELEASE profile_storage');
  } catch (err) {
    db.exec('ROLLBACK TO profile_storage; RELEASE profile_storage');
    throw err;
  }
}

function legacyRow(db: DB) {
  return db.prepare("SELECT value_json FROM settings WHERE key='modelProfiles'").get() as { value_json: string } | undefined;
}

export function migrateModelProfiles(db: DB) {
  atomic(db, () => {
    db.exec(MODEL_PROFILES_DDL);
    const legacy = legacyRow(db);
    if (!legacy) return;
    const source = JSON.parse(legacy.value_json);
    const incoming = rowsOf(source);
    const current = rows(db);
    if (current.length && JSON.stringify(current) !== JSON.stringify(incoming)) {
      throw new Error('检测到两份不同的模型方案，未覆盖原始记录');
    }
    replaceRows(db, incoming);
    if (JSON.stringify(readModelProfiles(db)) !== JSON.stringify(source)) {
      throw new Error('模型方案迁移校验失败');
    }
    db.prepare("DELETE FROM settings WHERE key='modelProfiles'").run();
  });
}

export function saveModelProfiles(db: DB, value: unknown) {
  const incoming = rowsOf(value);
  atomic(db, () => {
    if (legacyRow(db)) throw new Error('原模型方案尚未迁移，无法覆盖');
    replaceRows(db, incoming);
  });
}
