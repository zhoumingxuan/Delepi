import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryFixture } from './smart-edit-memory-fixture.mjs';

test('SE17 32 条记忆交叉排序，当前项目与会话、无项目、查询补集、去重', async t => {
  const { db, createEditMemory } = await memoryFixture(t);
  const insert = db.prepare('INSERT INTO memories VALUES (?,?,?,?,?,?,?,?,?)');
  for (let id = 1; id <= 32; id++) {
    const n = String(id).padStart(2, '0');
    insert.run(id, id <= 2 ? 'p' : 'other', id === 1 || id === 3 ? 'c' : null,
      '规范', '标题' + n, '内容' + n, '场景', '2026-12-01 10:00:' + n, id <= 10 ? '2026-12-02 10:00:' + n : null);
  }
  const ids = origin => [...createEditMemory(origin).prompt.matchAll(/"记忆ID":(\d+)/g)].map(m => Number(m[1]));
  const bound = ids({ projectId: 'p', conversationId: 'c' });
  assert.deepEqual(bound.slice(0, 4), [1, 2, 3, 32]);
  assert.deepEqual(bound.slice(20), [10, 9, 8, 7, 6, 5, 4]);
  assert.equal(new Set(bound).size, bound.length);
  assert.deepEqual(ids({ conversationId: 'c' }).slice(0, 4), [3, 1, 32, 31]);
  assert.deepEqual(ids({}).slice(0, 3), [32, 31, 30]);
});

test('SE18 提示词严格约束流水账，使用原有记忆工具跨会话查询、删除和清理关联', async t => {
  const { db, createEditMemory } = await memoryFixture(t);
  const a = createEditMemory({ projectId: 'alpha', conversationId: 'first' });
  const good = { id: 501, title: '商品编码格式', type: '规范', content: '导入商品编码时须按文本处理，保留前导零。',
    applicable_scenes: '适用于本机商品目录导入，不适用于销售数量。' };
  const write = (...memories) => a.execute('record_memories', JSON.stringify({ memories }), '记住商品编码规则');
  const get = () => db.prepare('SELECT * FROM memories ORDER BY id').all();
  assert.match(a.prompt, /高通用性和高复用价值/);
  assert.match(a.prompt, /严禁写入流水账/);
  assert.equal(write(good, { ...good, id: 501 }).success, false);
  assert.equal(get().length, 0);
  const result = write(good);
  assert.ok(result.success, result.message);
  assert.equal(write(good).success, false);
  assert.equal(get()[0].project_id, 'alpha');
  assert.equal(get()[0].conversation_id, 'first');
  const b = createEditMemory({ projectId: 'beta', conversationId: 'second' });
  assert.match(b.prompt, /由当前会话产生":"否/);
  assert.ok(b.execute('query_memories', '{"ids":[501]}', '查找编码规范').success);
  const del = () => b.execute('delete_memories', '{"ids":[501]}');
  const linked = write({ ...good, id: 502, title: '供应商编码', content: '供应商编码同样按文本导入，禁止转浮点。', related_ids: [501] });
  assert.ok(linked.success, linked.message);
  assert.equal(del().success, true);
  assert.deepEqual(get().map(r => r.id), [502]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_relations').get().n, 0);
  assert.ok(a.execute('delete_memories', '{"ids":[502]}', '请删除记忆502').success);
  assert.deepEqual(get(), []);
});
