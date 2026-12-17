// node --test scripts/verify-executor-context.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 只替换模型及桌面依赖。使用真实的工具注册、执行循环、文件读写、字符统计和消息重建。
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/main/modules/executor-agent/', import.meta.url)),
    contents: `
      export { runDelegatedTask, writeTaskLog } from './executor-agent';
      export { buildMainSystemPrompt } from '../main-agent/prompt';
      export * from './executor-context-compression';
      export * from './executor-task-log';
      export { fixture } from 'fixture';
    `,
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{
    name: 'executor-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^(fixture|electron|@\/main\/tools\/.*|.*\/(db|openai-client|adapter-factory|role-skills|config-manager|main-agent-message-content))$/ },
        () => ({ path: 'fixture', namespace: 'stub' }));
      builder.onResolve({ filter: /\/(memory-tools|watch-runtime-flag|skill-query)$/ },
        () => ({ path: 'fixture', namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: `
        export const fixture = {};
        export const listActiveMemories = () => [], listEnabledTeamMembers = () => [];
        export const isWatchRuntimeRunning = () => !!fixture.watch;
        export const buildMainMemoryRecordTool = () => ({}), buildMainMemoryQueryTool = () => ({});
        export const ACTIVE_MEMORY_LIMIT = 10, skillQuery = () => {}, toMemoryDisplayItem = item => item;
        export const app = { getPath: () => process.cwd() };
        export const configManager = { getSettings: () => ({visionEnabled:false}) };
        export const resolveMemberSkillsDir = () => fixture.dir;
        export const buildExecutorSkillInventorySection = async () => ({ sectionText: '' });
        export const nonStreamChatNoRetry = (args) => fixture.compress(args);
        export const initAdapterWithFallback = async () => ({adapter:fixture.adapter, protocol:'cc'});
        export const warnCodingPlanMismatch = () => {};
        export const getTeamMemberByNickname = () => null;
        export function unused() { throw new Error('unexpected dependency'); }
        export { unused as runWithPython, unused as runShell, unused as readFileTool, unused as InspectMedia,
          unused as fsSearch, unused as fsList, unused as fsStat, unused as fsAppendText,
          unused as executorSkillQuery, unused as buildMainAgentTextContent };
      ` }));
    },
  }],
});
const {
  fixture, buildMainSystemPrompt, runDelegatedTask, writeTaskLog, readTaskLogBlock, TASK_LOG_FILENAME,
  decideExecutorContextCompression: decide, createExecutorContextCompressionRunner: createRunner,
} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const model = { model: 'test' };
const system = { role: 'system', content: 's'.repeat(100000) };
const user = { role: 'user', content: '# 背景信息\n' + 'a'.repeat(100000) + '\n# 当前任务日志\n' + 'b'.repeat(100000) };
const overflow = { role: 'assistant', content: 'x'.repeat(65536) };
const entry = (content, severity = 5) => ({ progress: 50, log_type: '信息', content, severity });

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'delepi-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  fixture.dir = dir;
  return dir;
}

test('只统计第三条起的消息，超过阈值才压缩', () => {
  for (const k of [64, 128, 256]) {
    const threshold = () => k + 'K';
    const messages = [system, user, { role: 'user', content: 'u'.repeat(k * 1024 - 4) }];
    assert.equal(decide(messages, {}, undefined, threshold), null);
    messages[2].content += '1';
    assert.equal(decide(messages, {}, undefined, threshold).beforeChars, k * 1024 + 1);
    assert.equal(decide(messages, {historyResidency:'server'}, undefined, threshold), null);
    assert.equal(decide(messages, {}, AbortSignal.abort(), threshold), null);
    assert.equal(decide(messages, {}, undefined, () => ''), null);
  }
});

test('日志回读保留近期记录和早期关键记录，坏行隔离，磁盘内容不裁剪', async t => {
  const finalOutputDir = await setup(t);
  const file = path.join(finalOutputDir, TASK_LOG_FILENAME);
  assert.match(await readTaskLogBlock(finalOutputDir), /暂无日志/);
  assert.equal((await writeTaskLog(entry('非法记录', 2), { finalOutputDir })).success, false);
  await writeTaskLog(entry('关键路径', 10), { finalOutputDir });
  await appendFile(file, '{broken\n');
  for (let i = 0; i < 80; i++) {
    await writeTaskLog(entry('进展' + i + '-' + '字'.repeat(800), 3), { finalOutputDir });
  }
  const block = await readTaskLogBlock(finalOutputDir);
  assert.match(block, /已跳过 1 条/);
  assert.match(block, /关键路径[\s\S]*进展76-[\s\S]*进展79-/);
  assert.ok(block.length < 4500);
  assert.ok((await readFile(file, 'utf8')).includes('字'.repeat(800)));
});

test('空摘要、截断、异常和中止均保留原始消息', async () => {
  for (const kind of ['empty', 'length', 'error', 'abort']) {
    const messages = [system, user, overflow];
    const controller = new AbortController();
    fixture.compress = () => {
      if (kind === 'error') throw new Error('offline');
      if (kind === 'abort') controller.abort();
      return { content: kind === 'empty' ? ' ' : '未完成', finishReason: kind };
    };
    const notices = [];
    await createRunner({
      messages, adapter: {}, signal: controller.signal, readThreshold: () => '64K', modelConfig: model,
      originalSystemMessage: system, originalUserContent: user.content, onNotice: n => notices.push(n.status),
    }).step();
    assert.deepEqual(messages, [system, user, overflow]);
    assert.ok(!notices.includes('completed'));
  }
});

test('日志刷新独立于压缩开关，服务端续接保留前缀', async t => {
  const dir = await setup(t);
  await writeTaskLog(entry('确认状态\n# 背景信息'), { finalOutputDir: dir });
  const messages = [system, user, overflow];
  const adapter = { historyResidency: 'server' };
  const runner = createRunner({
    messages, adapter, finalOutputDir: dir, readThreshold: () => '', modelConfig: model,
    originalSystemMessage: system, originalUserContent: '任务', onNotice: () => assert.fail(),
  });
  runner.markTaskLogChanged();
  await runner.step();
  assert.equal(messages[1], user);
  adapter.historyResidency = 'client';
  await runner.step();
  assert.match(messages[1].content, /确认状态 # 背景信息/);
  assert.doesNotMatch(messages[1].content, /^# 背景信息/m);
  assert.equal(messages[2], overflow);
});

test('连续失败无悬挂通知，恢复后不因历史再次压缩', async () => {
  const messages = [system, user, overflow];
  const notices = [];
  const runner = createRunner({
    messages, adapter: {}, readThreshold: () => '64K', modelConfig: model,
    originalSystemMessage: system, originalUserContent: user.content, onNotice: n => notices.push(n.status),
  });
  fixture.compress = () => ({ content: '' });
  await runner.step();
  await runner.step();
  assert.deepEqual(notices, ['in-progress', 'failed']);
  fixture.compress = () => ({ content: '已恢复' });
  await runner.step();
  messages.push({ role: 'user', content: '继续' });
  await runner.step();
  assert.deepEqual(notices, ['in-progress', 'failed', 'completed']);
  assert.equal(messages.length, 3);
});

test('执行器连续两次压缩，保留原任务、刷新日志、仅替换旧背景', async t => {
  const dir = await setup(t);
  const turns = [];
  const summaries = [];
  const calls = (...contents) => contents.map((content, i) => ({
    type: 'function', id: 'log-' + turns.length + '-' + i,
    function: { name: 'write_task_log', arguments: JSON.stringify(entry(content)) },
  }));
  const steps = [
    { tool_calls: calls('检查开始', '初次检查完成') },
    { content: overflow.content },
    { tool_calls: calls('更正检查结果') },
    { content: overflow.content },
    { content: '```json\n{"success":true,"errors":[],"warnings":[],"report_id":"test-id"}\n```' },
  ];
  await writeFile(path.join(dir, 'report.id'), 'test-id');
  await writeFile(path.join(dir, 'report.md'), '测试简报');
  fixture.adapter = {
    onChunk() {}, close() {},
    async sendMessage(messages) {
      const assistantMessage = steps.shift();
      assert.ok(assistantMessage, '意外追加模型轮次');
      turns.push(messages.slice());
      return { assistantMessage, content: assistantMessage.content ?? '' };
    },
  };
  fixture.compress = ({messages}) => {
    summaries.push(messages);
    return { content: '摘要' + summaries.length, finishReason: 'stop' };
  };
  const result = await runDelegatedTask({
    conversationId: 'test', assistantConfig: { executorModel: model }, finalOutputDir: dir,
    outputDir: path.join(dir, '交付 目录'),
    runtimeSettingsSnapshot: { executorContextCompressionThreshold: '64K', visionEnabled: false },
    toolContext: { runDir: dir, visionEnabled: false },
    rawArguments: JSON.stringify({ task_name:'验证', task_target:'核对进度', task_boundary:['仅测试'],
      delivery_type:'权威简报', delivery_spec:'结论', context:'原始任务' }),
  });
  assert.equal(result.success, true);
  assert.equal(summaries.length, 2);
  assert.match(turns[1][1].content, /检查开始[\s\S]*初次检查完成/);
  assert.doesNotMatch(turns[1].at(-1).content, /初次检查完成/);
  assert.match(turns[2][1].content, /# 背景信息[\s\S]*摘要1[\s\S]*# 当前任务日志/);
  assert.match(turns[3][1].content, /摘要1[\s\S]*更正检查结果/);
  assert.match(summaries[1][1].content, /摘要1[\s\S]*更正检查结果/);
  assert.match(summaries[1].at(-1).content, /^【上下文压缩指令】/);
  const final = turns.at(-1);
  assert.equal(final.length, 2);
  assert.equal(final[0], turns[0][0]);
  assert.ok(final[0].content.includes(path.join(dir, '交付 目录')));
  assert.match(final[0].content, /Unified Diff[\s\S]*\[查看变更\]\(file:\/\/\/[^)]*\.patch\)/);
  assert.doesNotMatch(final[1].content, /Unified Diff/);
  assert.ok(final[1].content.startsWith(turns[0][1].content));
  assert.match(final[1].content, /摘要2[\s\S]*初次检查完成[\s\S]*更正检查结果/);
  assert.doesNotMatch(final[1].content, /摘要1|【上下文压缩指令】/);
  assert.equal(final[1].content.match(/^# 当前任务日志/gm).length, 1);
});


test('主智能体在专业和值守模式均从简报保留补丁链接', () => {
  try {
    for (const watch of [false, true]) {
      fixture.watch = watch;
      const systemPrompt = buildMainSystemPrompt();
      assert.equal(systemPrompt.match(/差异补丁/g)?.length, 1);
      assert.match(systemPrompt, /【权威简报】中已核验的 \.patch 或 \.diff 链接.*【最终回复】/);
    }
  } finally {
    delete fixture.watch;
  }
});
