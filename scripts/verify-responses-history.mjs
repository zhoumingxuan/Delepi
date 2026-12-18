// node --test scripts/verify-responses-history.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/main/modules/llm/adapters/responses-adapter.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { ResponsesAdapter } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const reasoning = {
  type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque',
  summary: [{ type: 'summary_text', text: '摘要' }],
};
const message = {
  type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary',
  content: [{ type: 'output_text', text: '正在读取', annotations: [] }],
};
const call = id => ({
  type: 'function_call', id: 'fc_' + id, call_id: id, name: 'read', arguments: '{"id":"' + id + '"}',
});
const result = id => ({ role: 'tool', tool_call_id: id, content: 'result-' + id });
const wireResult = id => ({ type: 'function_call_output', call_id: id, output: 'result-' + id });
const user = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const initial = () => [{ role: 'user', content: '开始' }];
const events = (...list) => new Response(list.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
const completed = (output, store = false, id = 'resp_1') =>
  events({ type: 'response.completed', response: { id, store, output } });

async function session(t, ...replies) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://fixture.invalid/responses');
    const body = JSON.parse(options.body);
    if (body.delepi_protocol_probe) return new Response('');
    requests.push(body);
    assert.ok(replies.length, '意外的额外请求');
    return replies.shift();
  });
  const adapter = new ResponsesAdapter();
  t.after(() => adapter.close());
  const init = await adapter.init({
    api: { model: 'test', baseUrl: 'https://fixture.invalid', apiKey: 'test' },
    thinkingLevel: '', systemMessage: 'system',
  });
  assert.equal(init.success, true);
  return { adapter, requests, send: messages => adapter.sendMessage(messages, { multimodal: false }) };
}

// 执行器为显示和压缩另建消息，原始输出不应出现在可序列化的宿主历史里。
function accept(messages, turn, ...ids) {
  const display = { ...turn.assistantMessage, reasoning_content: turn.reasoning };
  turn.bindHistoryMessage(display);
  messages.push(display, ...ids.map(result));
}

test('无状态按原序回放每条原始输出，再追加并行工具结果', async t => {
  const output = [reasoning, message, call('a'), call('b')];
  const { send, requests } = await session(t, completed(output), completed([]));
  const history = initial();
  accept(history, await send(history), 'b', 'a');
  assert.doesNotMatch(JSON.stringify(history), /opaque/);
  history[0] = { role: 'user', content: '刷新任务日志' };
  await send(history);
  assert.deepEqual(requests[1].input, [user('刷新任务日志'), ...output, wireResult('b'), wireResult('a')]);
  assert.equal(requests[1].previous_response_id, undefined);
});

test('store=true 仅续传工具结果与新提示，回显消失后完整恢复多轮输出', async t => {
  const first = [reasoning, call('a'), call('b')];
  const second = [message, call('c')];
  const { send, requests, adapter } = await session(t,
    completed(first, true), completed(second, false, 'resp_2'), completed([]));
  const history = initial();
  accept(history, await send(history), 'a', 'b');
  adapter.insertMessage({ role: 'user', content: '补充' });
  accept(history, await send(history), 'c');
  assert.equal(requests[1].store, true);
  assert.equal(requests[1].instructions, 'system');
  assert.equal(requests[1].previous_response_id, 'resp_1');
  const delta = [wireResult('a'), wireResult('b'), user('补充')];
  assert.deepEqual(requests[1].input, delta);
  await send(history);
  assert.equal(requests[2].previous_response_id, undefined);
  assert.deepEqual(requests[2].input, [user('开始'), ...first, ...delta, ...second, wireResult('c')]);
});

for (const transport of ['HTTP', 'SSE']) {
  test(transport + ' 续接失效后重发完整历史，不重复插入提示或工具结果', async t => {
    const error = { code: 'previous_response_not_found', message: 'not found' };
    const failed = transport === 'HTTP'
      ? Response.json({ error }, { status: 400 })
      : events({ type: 'response.failed', response: { error } });
    const output = [reasoning, call('a')];
    const { send, requests, adapter } = await session(t, completed(output, true), failed, completed([]));
    const history = initial();
    accept(history, await send(history), 'a');
    adapter.insertMessage({ role: 'user', content: '补充' });
    await send(history);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1].input, [wireResult('a'), user('补充')]);
    assert.equal(requests[2].previous_response_id, undefined);
    assert.equal(requests[2].store, undefined);
    assert.deepEqual(requests[2].input, [user('开始'), ...output, wireResult('a'), user('补充')]);
  });
}

test('终结帧无 output 时按 output_index 恢复 done 事件，压缩后不重放旧内容', async t => {
  const done = (output_index, item) => ({ type: 'response.output_item.done', output_index, item });
  const { send, requests } = await session(t, events(
    done(1, call('a')), done(0, reasoning), { type: 'response.completed', response: {} },
  ), completed([]), completed([]));
  const history = initial();
  const first = await send(history);
  history.push(first.assistantMessage, result('a'));
  await send(history);
  assert.deepEqual(requests[1].input, [user('开始'), reasoning, call('a'), wireResult('a')]);
  history.splice(0, history.length, { role: 'user', content: '压缩后' });
  await send(history);
  assert.deepEqual(requests[2].input, [user('压缩后')]);
});

test('端点拒绝 store 时切换为本地回放，终结快照覆盖流内片段', async t => {
  const error = { code: 'unknown_parameter', message: 'Unknown parameter: store' };
  const output = [reasoning, call('a')];
  const { send, requests } = await session(t,
    Response.json({ error }, { status: 400 }),
    events(
      { type: 'response.output_item.done', output_index: 0, item: { ...reasoning, summary: [] } },
      { type: 'response.completed', response: { id: 'resp_1', store: true, output } },
    ), completed([]));
  const history = initial();
  accept(history, await send(history), 'a');
  await send(history);
  assert.equal(requests[0].store, true);
  assert.equal(requests[1].store, undefined);
  assert.equal(requests[2].previous_response_id, undefined);
  assert.deepEqual(requests[2].input, [user('开始'), ...output, wireResult('a')]);
});

test('续接后遇到截断帧，下一轮仍保留本轮原生输出且不复用旧父响应', async t => {
  const { send, requests } = await session(t, completed([call('a')], true),
    events({ type: 'response.incomplete', response: {
      id: 'resp_2', output: [reasoning, message], incomplete_details: { reason: 'max_output_tokens' },
    } }), completed([]));
  const history = initial();
  accept(history, await send(history), 'a');
  const partial = await send(history);
  assert.equal(partial.finished.status, 'incomplete');
  accept(history, partial);
  history.push({ role: 'user', content: '继续' });
  await send(history);
  assert.equal(requests[2].previous_response_id, undefined);
  assert.deepEqual(requests[2].input, [user('开始'), call('a'), wireResult('a'), reasoning, message, user('继续')]);
});

test('未采纳的响应不推进续接位置，中间正文无新增输入时不发送空数组', async t => {
  const { send, requests } = await session(t,
    completed([call('reject')], true), completed([message], true, 'resp_2'), completed([]));
  const history = initial();
  await send(history);
  accept(history, await send(history));
  assert.deepEqual(requests[1], requests[0]);
  await send(history);
  assert.equal(requests[2].previous_response_id, undefined);
  assert.deepEqual(requests[2].input, [user('开始'), message]);
});

test('跨任务的旧历史只转换正文和调用，不从展示文本伪造原生思考项', async t => {
  const { send, requests } = await session(t, completed([]));
  await send([{ role: 'assistant', content: '旧回复', reasoning_content: '历史思考' }, ...initial()]);
  assert.deepEqual(requests[0].input, [
    { type: 'message', role: 'assistant', content: '旧回复' }, user('开始'),
  ]);
});
