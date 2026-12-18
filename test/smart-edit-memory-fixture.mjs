import { build } from 'esbuild';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export async function memoryFixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'delepi-memory-test-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); return rm(dir, { recursive: true, force: true }); });
  const sql = await readFile('src/main/db/sqlite-adapter.ts', 'utf8');
  for (const table of ['settings', 'memories', 'memory_relations']) {
    db.exec(sql.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + table + ' [^;]*;'))[0]);
  }
  db.transaction = fn => (...args) => {
    db.exec('BEGIN');
    try { const result = fn(...args); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const bundle = await build({
    stdin: { contents: "export * from './src/main/tools/memory-tools'; export * from './src/main/modules/main-agent/memory-tools'; export * from './src/main/modules/smart-edit/prompt'; export { ACTIVE_MEMORY_LIMIT, listActiveMemories } from './src/main/db/repositories/memory.repo';", resolveDir: process.cwd() },
    bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
    define: { 'process.resourcesPath': JSON.stringify(dir) },
    plugins: [{ name: 'memory-only', setup(builder) {
      builder.onResolve({ filter: /^\.\.\/db$/ }, () => ({ path: path.resolve('src/main/db/repositories/memory.repo.ts') }));
      builder.onResolve({ filter: /\/sqlite-adapter$/ }, () => ({ path: 'test-db', external: true }));
    } }],
  });
  const require = createRequire(import.meta.url);
  const mod = { exports: {} };
  const mocks = { 'test-db': { getDb: () => db }, electron: { app: { isPackaged: true, getPath: () => dir } } };
  new Function('module', 'require', bundle.outputFiles[0].text)(mod, id => mocks[id] ?? require(id));
  const { ACTIVE_MEMORY_LIMIT, listActiveMemories, toMemoryDisplayItem, buildSmartEditSystemPrompt, executeMemoryTool } = mod.exports;
  function createEditMemory(origin) {
    const active = listActiveMemories(ACTIVE_MEMORY_LIMIT, origin).map(item => toMemoryDisplayItem(item, origin.conversationId));
    return { prompt: buildSmartEditSystemPrompt({ kind: 'text' }, active, origin.projectId),
      execute: (name, raw) => executeMemoryTool(name, raw, origin) };
  }
  const memory = {
    activeMemoryItems: origin => listActiveMemories(ACTIVE_MEMORY_LIMIT, origin).map(record => toMemoryDisplayItem(record, origin.conversationId)),
    memoryTools: [mod.exports.buildMainMemoryRecordTool(), mod.exports.buildMainMemoryQueryTool(), mod.exports.buildMainMemoryDeleteTool()],
    executeMemoryTool,
  };
  return { db, createEditMemory, memory, ...mod.exports };
}
