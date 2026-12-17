// 生成供旧版客户端使用的独立副本。源数据库只读，目标必须尚不存在。
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function restoreLegacyProfiles(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare("SELECT value_json FROM settings WHERE key='modelProfiles'");
    if (current.get()) throw new Error('目标中已有旧版方案，已停止回退');
    const rows = db.prepare('SELECT value_json FROM model_profiles ORDER BY position, id').all();
    const json = JSON.stringify(rows.map(row => JSON.parse(row.value_json)));
    db.prepare("INSERT INTO settings(key,value_json,updated_at) VALUES('modelProfiles',?,?)")
      .run(json, new Date().toISOString());
    if (current.get()?.value_json !== json) throw new Error('回退校验失败');
    db.exec('DROP TABLE model_profiles');
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('副本完整性检查失败');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [src, dest] = process.argv.slice(2);
  if (!src || !dest || existsSync(dest)) throw new Error('请传入源数据库文件和不存在的目标文件路径');
  const source = new DatabaseSync(src, { readOnly: true });
  try {
    source.prepare('VACUUM INTO ?').run(resolve(dest));
  } finally {
    source.close();
  }
  const target = new DatabaseSync(dest);
  try {
    restoreLegacyProfiles(target);
    console.log('旧版副本已生成并完成校验');
  } finally {
    target.close();
  }
}
