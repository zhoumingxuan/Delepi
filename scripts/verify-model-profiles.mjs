import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { restoreLegacyProfiles } from './rollback-model-profiles.mjs';

const source = readFileSync(new URL('../src/main/db/model-profiles.ts', import.meta.url), 'utf8');
const { migrateModelProfiles, readModelProfiles, saveModelProfiles, MODEL_PROFILES_DDL } =
  await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
const schema = readFileSync(new URL('../src/main/resources/schema/schema.sql', import.meta.url), 'utf8');
const profiles = [{ id: 'b', name: '甲', mainThinkingLevel: '', custom: { old: true } }, { id: 'a', name: '乙' }];
function create(value) {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL);" +
    "CREATE TABLE conversations(id TEXT PRIMARY KEY,model_profile_id TEXT);" +
    "INSERT INTO conversations VALUES ('old','b'), ('missing','gone'), ('empty','');" +
    "INSERT INTO settings VALUES ('activeProfileId','\"a\"','now');");
  if (value !== undefined) db.prepare("INSERT INTO settings VALUES ('modelProfiles',?,'now')").run(JSON.stringify(value));
  return db;
}
test('新库建表与既有库补表一致', () => {
  assert.ok(schema.replaceAll('\r\n', '\n').includes(MODEL_PROFILES_DDL));
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  migrateModelProfiles(db);
  assert.deepEqual(readModelProfiles(db), []);
  db.close();
});
test('旧方案迁移、重复启动、保存、回退及再次升级保持绑定与顺序', () => {
  const db = create(profiles);
  const binding = db.prepare('SELECT * FROM conversations').all();
  migrateModelProfiles(db);
  migrateModelProfiles(db);
  assert.deepEqual(readModelProfiles(db), profiles);
  assert.equal(db.prepare("SELECT * FROM settings WHERE key='modelProfiles'").get(), undefined);
  const edited = [{ ...profiles[0], name: '改名' }, profiles[1]];
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  saveModelProfiles(db, edited);
  assert.equal(changes() - before, 1);
  const directory = mkdtempSync(join(tmpdir(), 'delepi-db-test-'));
  const src = join(directory, 'test.sqlite');
  const dest = join(directory, 'rollback.sqlite');
  const script = fileURLToPath(new URL('./rollback-model-profiles.mjs', import.meta.url));
  try {
    db.prepare('VACUUM INTO ?').run(src);
    execFileSync(process.execPath, [script, src, dest]);
    const old = new DatabaseSync(dest, { readOnly: true });
    const original = new DatabaseSync(src, { readOnly: true });
    try {
      assert.deepEqual(readModelProfiles(original), edited);
      assert.deepEqual(JSON.parse(old.prepare("SELECT value_json FROM settings WHERE key='modelProfiles'").get().value_json), edited);
      assert.deepEqual(old.prepare('SELECT * FROM conversations').all(), binding);
      assert.throws(() => original.prepare("DELETE FROM model_profiles").run());
    } finally {
      original.close();
      old.close();
    }
  } finally {
    for (const path of [src, dest]) {
      try { unlinkSync(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    rmdirSync(directory);
  }
  restoreLegacyProfiles(db);
  assert.deepEqual(JSON.parse(db.prepare("SELECT value_json FROM settings WHERE key='modelProfiles'").get().value_json), edited);
  migrateModelProfiles(db);
  assert.deepEqual(readModelProfiles(db), edited);
  assert.deepEqual(db.prepare('SELECT * FROM conversations').all(), binding);
  assert.equal(db.prepare("SELECT value_json FROM settings WHERE key='activeProfileId'").get().value_json, '"a"');
  saveModelProfiles(db, []);
  migrateModelProfiles(db);
  assert.deepEqual(readModelProfiles(db), []);
  db.close();
});
test('异常旧记录拒绝覆盖', () => {
  for (const value of [[profiles[0], profiles[0]], [{}], [null], null, 'bad']) {
    const db = create(value);
    assert.throws(() => migrateModelProfiles(db));
    assert.deepEqual(readModelProfiles(db, value), []);
    assert.equal(db.prepare("SELECT value_json FROM settings WHERE key='modelProfiles'").get().value_json, JSON.stringify(value));
    assert.throws(() => saveModelProfiles(db, []));
    db.close();
  }
});
test('写入中断或新旧冲突不会留下部分迁移', () => {
  const db = create(profiles);
  db.exec(MODEL_PROFILES_DDL);
  db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON model_profiles WHEN NEW.id='a' BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.throws(() => migrateModelProfiles(db));
  assert.deepEqual(readModelProfiles(db), []);
  db.exec("DROP TRIGGER reject_second; INSERT INTO model_profiles VALUES ('other',0,'{\"id\":\"other\"}')");
  assert.throws(() => migrateModelProfiles(db));
  assert.throws(() => restoreLegacyProfiles(db));
  assert.deepEqual(readModelProfiles(db, profiles), profiles);
  assert.deepEqual(readModelProfiles(db), [{ id: 'other' }]);
  assert.equal(db.prepare("SELECT value_json FROM settings WHERE key='modelProfiles'").get().value_json, JSON.stringify(profiles));
  db.close();
});
