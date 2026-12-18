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
      export { runDelegatedTask } from './executor-agent';
      export { writeTaskLog, authoritativeBriefRead, authoritativeBriefWrite } from '../../tools/task-output';
      export { getExecutorOpenAITools, executeToolCall } from '../../tools/executor-registry';
      export { mcpInventory } from '../../tools/role-mcp';
      export { readTools, missingFile } from '../../../shared/role-tools';
      export { buildExecutorSystemPrompt } from './executor-system-prompt';
      export { deliverBriefDiff } from './brief-diff';
      export { buildMainSystemPrompt, buildMainTools, MAIN_TOOLS } from '../main-agent/prompt';
      export { snapshotTarget } from '../../../shared/project-ssh';
      export * from './executor-context-compression';
      export * from './executor-task-log';
      export { fixture } from 'fixture';
    `,
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{
    name: 'executor-fixture',
    setup(builder) {
      builder.onResolve({ filter: /project-files\/(versions|version-store)$/ }, () => ({ path: 'fixture', namespace: 'stub' }));
      builder.onResolve({ filter: /^(fixture|electron|@\/main\/tools\/.*|.*\/(db|openai-client|adapter-factory|role-skills|config-manager|main-agent-message-content))$/ },
        () => ({ path: 'fixture', namespace: 'stub' }));
      builder.onResolve({ filter: /\/(watch-runtime-flag|skill-query|storage-paths)$/ },
        () => ({ path: 'fixture', namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: `
        export const fixture = {};
        export const dialog = {}, openStore = unused, changes = unused, versions = unused;
        export const resolveConversationOutputDir = () => fixture.output, resolveConversationDir = () => fixture.dir;
        export const listActiveMemories = () => fixture.memories || [], listEnabledTeamMembers = () => [];
        export const isWatchRuntimeRunning = () => !!fixture.watch;
        export const MEMORY_ERR={}, ACTIVE_MEMORY_LIMIT = 10, skillQuery = () => {};
        export { unused as deleteMemories, unused as describeMemoryValueType, unused as queryMemoriesByIds,
          unused as queryMemoriesByTimeRange, unused as recordMemories };
        export const app = { getPath: () => process.cwd() };
        export const configManager = { getSettings: () => ({visionEnabled:false}) };
        export const resolveMemberSkillsDir = () => fixture.dir;
        export const buildExecutorSkillInventorySection = async () => ({ sectionText: '' });
        export const nonStreamChatNoRetry = (args) => fixture.compress(args);
        export const initAdapterWithFallback = async () => ({adapter:fixture.adapter, protocol:'cc'});
        export const warnCodingPlanMismatch = () => {};
        export const toolsForExecutor = () => fixture.roleTools ?? [];
        export const runRoleScript = async (script, argv) => {
          fixture.lastScript = script;
          return { returncode: 0, stdout: JSON.stringify(argv), stderr: '' };
        };
        export const getTeamMemberByNickname = nickname => nickname === '小林' ? {nickname,skillTags:[],profession:'审校'} : null;
        export function unused() { throw new Error('unexpected dependency'); }
        function localTool(input,context) {
          fixture.toolContext = context;
          return {success:true,code:'OK',message:'ok',data:{input,runDir:context.runDir}};
        }
        export { localTool as runWithPython, unused as runShell, localTool as readFileTool, unused as InspectMedia,
          unused as fsSearch, localTool as fsList, unused as fsStat, unused as fsAppendText,
          unused as executorSkillQuery, unused as buildMainAgentTextContent };
      ` }));
    },
  }],
});
const {
  getExecutorOpenAITools, executeToolCall, mcpInventory, readTools, missingFile, buildExecutorSystemPrompt, deliverBriefDiff, authoritativeBriefRead, authoritativeBriefWrite,
  fixture, snapshotTarget, buildMainSystemPrompt, buildMainTools, MAIN_TOOLS, runDelegatedTask, writeTaskLog, readTaskLogBlock, TASK_LOG_FILENAME,
  decideExecutorContextCompression: decide, createExecutorContextCompressionRunner: createRunner,
} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const model = { model: 'test' };
test('角色 MCP 仅完整工具可见，清单不携带协议和脚本', async () => {
  const tool = {name:'count',conditions:'统计字符',protocol:{script:'count.py',parameters:{text:{type:'string',required:true}}},scripts:{'count.py':'print(1)'}};
  const args = JSON.stringify({ operation:'查询协议', tool_name:'count' });
  assert.equal(mcpInventory([]),'');
  assert.doesNotMatch(mcpInventory([tool]),/count\.py|print\(1\)/);
  assert.match(mcpInventory([tool]),/统计字符/);
  assert.ok(!MAIN_TOOLS.some(t=>t.function.name==='mcp'));
  assert.deepEqual(getExecutorOpenAITools(['mcp']),[]);
  assert.equal((await executeToolCall('mcp',args,'a',{roleTools:[]})).result.code,'TOOL_NOT_FOUND');
  const names=getExecutorOpenAITools(undefined,undefined,true).map(t=>t.function.name);
  assert.equal(names.indexOf('mcp'),names.indexOf('run_with_python')-1);
  const context={roleTools:[tool],visionEnabled:false};
  assert.deepEqual((await executeToolCall('mcp',args,'a',context)).result.data,tool.protocol);
  assert.equal((await executeToolCall('mcp',args.replace('count','other'),'b',context)).result.success,false);
  const call = JSON.stringify({ operation:'发起调用', tool_name:'count', args:'--text "年度 报告"' });
  const { result } = await executeToolCall('mcp',call,'c',context);
  assert.deepEqual(JSON.parse(result.data.stdout), ['--text', '年度 报告']);
});
test('角色 MCP 同包多接口按名称分发，草稿不影响完整接口', async () => {
  const files = {
    yaml: '- name: alpha\n  applicable_conditions: 甲\n- name: beta\n  applicable_conditions: 乙',
    json: JSON.stringify({ beta: { script: 'b.py' }, alpha: { script: 'a.py', parameters: { n: { type: 'integer' } } } }),
    scripts: { 'a.py': 'print(1)', 'b.py': 'print(2)' },
  };
  const roleTools = readTools(files);
  assert.deepEqual(roleTools.map(tool => tool.name), ['alpha', 'beta']);
  for (const [tool_name, script, args] of [['alpha','a.py','--n 3'], ['beta','b.py',undefined]]) {
    const invoke = async (operation, args) => (await executeToolCall('mcp',
      JSON.stringify({operation, tool_name, args}), 'id', {roleTools})).result;
    assert.deepEqual((await invoke('查询协议')).data, JSON.parse(files.json)[tool_name]);
    assert.ok((await invoke('发起调用',args)).success);
    assert.equal(path.basename(fixture.lastScript),script);
  }
  const partial = readTools({...files, scripts:{'b.py':'print(2)'}});
  assert.deepEqual(partial.filter(item => !missingFile(item)).map(item => item.name), ['beta']);
  assert.ok(readTools({...files,json:''}).every(missingFile));
  assert.throws(() => readTools({...files,yaml:files.yaml.replace('beta','alpha')}),/重复/);
  assert.throws(() => readTools({...files,json:files.json.replace('beta','unknown')}),/unknown/);
  assert.equal(readTools({...files,yaml:'name: alpha\napplicable_conditions: 甲',json:'{"script":"a.py"}'})[0].protocol.script,'a.py');
});
test('本机环境信息紧跟执行者角色定义，仅远端另列目标环境', () => {
  for (const executionTarget of [{kind:'local'}, {kind:'ssh',ssh:{host:'build.example',username:'dev',port:22,directory:'/repo'}}]) {
    const system = buildExecutorSystemPrompt({executionTarget,memberSkillSectionText:'SKILLS'});
    assert.match(system, /# 角色定义[\s\S]*?# 本机环境\s+```\s+- 主机：.+\s+- 操作系统：.+\s+```\s+SKILLS/);
    assert.equal(system.includes('# 目标环境'), executionTarget.kind === 'ssh');
  }
});
test('Git 只在项目执行者提供，主智能体不注册，唯一参数 command', () => {
  assert.ok(!MAIN_TOOLS.some(t => t.function.name === 'git'));
  assert.equal(getExecutorOpenAITools(['git'], {kind:'local'}).length, 0);
  for (const target of [{kind:'local',projectDirectory:'/p'}, {kind:'ssh',ssh:{directory:'~'}}]) {
    const tools=getExecutorOpenAITools(['git'],target);
    assert.equal(tools.length,1);
    assert.deepEqual(Object.keys(tools[0].function.parameters.properties),['command']);
    assert.deepEqual(tools[0].function.parameters.required,['command']);
    assert.equal(tools[0].function.description.includes('【目标环境】'),target.kind==='ssh');
    assert.ok(!JSON.stringify(tools).includes('SSH 模式'));
  }
});
const system = { role: 'system', content: 's'.repeat(100000) };
const user = { role: 'user', content: '# 背景信息\n' + 'a'.repeat(100000) + '\n# 当前任务日志\n' + 'b'.repeat(100000) };
const overflow = { role: 'assistant', content: 'x'.repeat(65536) };
const entry = (content, severity = 5) => ({ progress: 50, log_type: '信息', content, severity });

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'delepi-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  fixture.dir = dir;
  fixture.output = path.join(dir,'output');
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

const ssh = {kind:'ssh',projectId:'task',ssh:{username:'dev',host:'build.example',port:2222,directory:'/work/repo'}};
for (const mode of ['local', 'ssh']) test(mode + ' 执行器连续两次压缩，保留原任务、环境、日志和简报规则', async t => {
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
    currentUploadedFiles: [{name:'需求.md',absolutePath:path.join(dir,'需求.md')}],
    runtimeSettingsSnapshot: { executorContextCompressionThreshold: '64K', visionEnabled: false },
    toolContext: { runDir: dir, visionEnabled: false, executionTarget: mode === 'ssh' ? ssh : undefined },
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
  if (mode === 'ssh') {
    for (const turn of turns) {
      assert.match(turn[0].content, /差异以 diff 代码块写入【权威简报】/);
      assert.equal(turn[0].content.split('# 目标环境').length,2);
      const block = turn[0].content.split('# 目标环境')[1].split('\n# 任务静态信息')[0];
      for (const field of ['SSH','build.example','2222','dev']) assert.ok(block.includes(field));
      assert.match(turn[0].content, /\/work\/repo/);
      assert.match(turn[0].content, /dev/);
      assert.match(turn[0].content, /2222/);
      const localHeadings = (content, names) => {
        for (const name of names) {
          const line = content.split('\n').find(row => row.trimStart().startsWith('# '+name) || row.startsWith('- a.'+name));
          assert.match(line ?? '', /【本机环境】.*非【目标环境】/, name);
        }
      };
      localHeadings(turn[0].content,['当前会话目录','扩展技能构建规范','扩展技能维护规则','人员扩展技能库使用说明']);
      localHeadings(turn[1].content,['当前会话目录','当前用户上传的文件清单']);
      assert.ok(turn[1].content.includes(path.join(dir,'需求.md')));
      assert.ok(turn[1].content.includes(dir));
      assert.match(turn[0].content, /项目主目录（属【目标环境】）：`\/work\/repo`/);
      assert.match(turn[0].content, /交付目录（属【目标环境】）：`\/work\/repo`/);
      assert.ok(!turn[0].content.includes(fixture.output));
    }
    assert.doesNotMatch(final[0].content, /补丁存至/);
  } else {
    assert.doesNotMatch(final[0].content + final[1].content, /build\.example|# 目标环境|【本机环境】/);
    assert.equal(final[0].content.split(fixture.output).length,2);
    assert.match(final[0].content, /补丁存至【交付目录】/);
    assert.doesNotMatch(final[0].content, /项目主目录/);
    assert.match(final[0].content, /Unified Diff[\s\S]*\[查看变更\]\(file:\/\/\/[^)]*\.patch\)/);
  }
  assert.doesNotMatch(final[1].content, /Unified Diff/);
  assert.ok(final[1].content.startsWith(turns[0][1].content));
  assert.match(final[1].content, /摘要2[\s\S]*初次检查完成[\s\S]*更正检查结果/);
  assert.doesNotMatch(final[1].content, /摘要1|【上下文压缩指令】/);
  assert.equal(final[1].content.match(/^# 当前任务日志/gm).length, 1);
});


test('SSH 委派沿用会话选择，保留文件工具和 Python，移除 run_shell',async ()=>{
  const delegate = MAIN_TOOLS.find(t=>t.function.name==='delegate_executor').function.parameters;
  assert.deepEqual(Object.keys(delegate.properties), [...delegate.required,'delivery_dir']);
  assert.equal(delegate.required.length,7);
  const tools = getExecutorOpenAITools(undefined,ssh).map(t=>t.function);
  const local = getExecutorOpenAITools().map(t=>t.function);
  assert.deepEqual(tools.map(t=>[t.name,t.parameters]), local.filter(t=>t.name!=='run_shell').map(t=>[t.name,t.parameters]));
  const note='此工具已支持对【目标环境】直接操作';
  const files=['fs_list','fs_stat','fs_search','read_file','fs_append_text'];
  for (const {name,description} of tools) {
    const original=local.find(t=>t.name===name).description;
    assert.ok(!original.includes(note));
    if (files.includes(name)) {
      assert.match(original,/不适配远程/);
      assert.doesNotMatch(description,/不适配远程|仅限于.*本地/);
      assert.deepEqual(description.split('\n').filter(line=>line.includes(note)).map(line=>line.trim()),['- **'+note+'**']);
    } else if (name === 'git') {
      assert.ok(description.includes('【目标环境】') && description.includes('【本机环境】'));
    } else assert.equal(description,original);
  }
  const shell=local.find(t=>t.name==='run_shell');
  assert.deepEqual(getExecutorOpenAITools(['run_shell'],ssh),[]);
  assert.deepEqual(Object.keys(shell.parameters.properties).sort(),['command','run_dir','suspend','timeout']);
  const context = {executionTarget:ssh,runDir:'local-dir',visionEnabled:false};
  const disabled=await executeToolCall('run_shell','{}','shell',context);
  assert.equal(disabled.result.code,'TOOL_NOT_FOUND');
  assert.doesNotMatch(disabled.result.message, /可用工具：.*run_shell/);
  for (const name of ['read_file','fs_list','run_with_python']) {
    const {result} = await executeToolCall(name,'{"context":{"runDir":"other"}}','1',context);
    assert.ok(result.success);
    assert.equal(result.data.runDir,'local-dir');
  }
  const { result } = await executeToolCall('inspect_media','{}','2',context);
  assert.equal(result.code,'TOOL_DISABLED_VISION_OFF');
  assert.match(buildMainSystemPrompt(ssh),/build.example/);
});

test('记忆继续按适用条件复用，新旧记录与当前环境同时可见',()=>{
  const record = MAIN_TOOLS.find(tool=>tool.function.name==='record_memories');
  const fields = record.function.parameters.properties.memories.items.properties;
  assert.match(fields.applicable_scenes.description,/写明适用环境，未注明默认为本机/);
  assert.equal(fields.environment,undefined);
  fixture.memories = ['旧记忆条件','仅远端开发环境'].map(applicable_scenes=>({applicable_scenes,related_memories:[]}));
  try {
    for(const target of [undefined,ssh]){
      const system = buildMainSystemPrompt(target);
      assert.doesNotMatch(system,/写明适用环境/);
      assert.match(system,/旧记忆条件/);
      assert.match(system,/仅远端开发环境/);
      if (target) assert.match(system, /# 目标环境[\s\S]*build\.example/);
      else assert.doesNotMatch(system, /# 目标环境|【执行环境】本机/);
    }
  } finally { delete fixture.memories; }
});

test('本机项目路径随发送快照保留，未绑定与 SSH 不携带本机项目路径', () => {
  for (const projectDirectory of ['C:\\work\\季度报告', '/work/报表', '\\\\server\\docs\\报表']) {
    const original = {kind:'local',projectDirectory};
    const target = snapshotTarget(original);
    original.projectDirectory = '/other';
    assert.equal(target.projectDirectory,projectDirectory);
    assert.ok(Object.isFrozen(target));
  }
  assert.deepEqual(snapshotTarget({kind:'local'}),{kind:'local'});
  assert.equal(snapshotTarget({...ssh,projectDirectory:'C:\\local'}).projectDirectory,undefined);
  for (const projectDirectory of ['', 'relative', 'C:report', '/work\n伪造', 1]) {
    assert.throws(() => snapshotTarget({kind:'local',projectDirectory}),/绝对路径/);
  }
});

test('委派只向主模型展示项目主目录，按绑定和模式选择交付参数说明', async t => {
  const root = await setup(t);
  const local = {kind:'local',projectDirectory:path.join(root,'报告 资料')};
  const home = {...ssh,ssh:{...ssh.ssh,directory:''}};
  const spec = target => buildMainTools(target).find(tool=>tool.function.name==='delegate_executor').function.parameters;
  for (const [target,project,tip] of [
    [undefined,undefined,/当前会话的交付目录/], [local,local.projectDirectory,/【项目主目录】/],
    [ssh,ssh.ssh.directory,/远端【项目主目录】/], [home,'~',/远端【项目主目录】/],
  ]) {
    const message = buildMainSystemPrompt(target);
    assert.doesNotMatch(message, /# 交付目录/);
    if (project) assert.ok(message.includes('# 项目主目录\n```\n'+project+'\n```'));
    else assert.doesNotMatch(message,/# 项目主目录/);
    const schema = spec(target);
    assert.match(schema.properties.delivery_dir.description,tip);
    assert.deepEqual(Object.keys(schema.properties),[...schema.required,'delivery_dir']);
    assert.equal(schema.required.length,7);
  }
  assert.match(spec().properties.delivery_dir.description,/当前会话的交付目录/);
});

test('多次委派分别计算目录，显式位置不改项目，SSH 不使用本地交付路径', async t => {
  const dir=await setup(t);
  const project = path.join(dir,'本机 项目');
  const local = {kind:'local', projectDirectory:project};
  const output=path.join(dir,'output');
  const override=path.join(dir,'另存 副本');
  const home={...ssh,ssh:{...ssh.ssh,directory:''}};
  const protocol=path.join(dir,'task');
  await (await import('node:fs/promises')).mkdir(protocol);
  await writeFile(path.join(protocol,'report.id'),'test-id');
  await writeFile(path.join(protocol,'report.md'),'测试简报');
  for (const [target,requested,expected] of [
    [undefined,undefined,output],[undefined,'   ',output],[local,undefined,project],
    [local,override,override],[local,undefined,project],[ssh,undefined,'/work/repo'],
    [ssh,'/work/交付 结果','/work/交付 结果'],[home,undefined,'~/'],[home,'~/成果','~/成果'],
    [ssh,'~','~'],[ssh,'~/','~/'],[local,'~/成果',null],
    [ssh,'D:\\local',null],[local,'relative',null],[ssh,'dir',null],[local,123,null],
    [ssh,'/bad\n# 目录',null],
  ]) {
    const turns=[];
    fixture.toolContext=undefined;
    fixture.adapter={onChunk(){}, close(){}, async sendMessage(messages){
      turns.push(messages.slice());
      const assistantMessage=turns.length===1 ? {tool_calls:[{
        id:'script',type:'function',function:{name:'run_with_python',arguments:JSON.stringify({code:'print(1)'})}
      }]} : {content:'```json\n{"success":true,"errors":[],"warnings":[],"report_id":"test-id"}\n```'};
      return {assistantMessage,content:assistantMessage.content??''};
    }};
    const result=await runDelegatedTask({
      conversationId:'test',assistantConfig:{executorModel:model},finalOutputDir:protocol,
      runtimeSettingsSnapshot:{visionEnabled:false},
      toolContext:{executionTarget:target,runDir:dir,visionEnabled:false},
      rawArguments:JSON.stringify({task_name:'验证',member_nickname:'小林',task_target:'核对',
        task_boundary:['仅测试'],delivery_type:'权威简报',delivery_spec:'核对',context:'报告',delivery_dir:requested}),
    });
    if (!expected) {
      assert.equal(result.success,false);
      assert.match(result.message,/delivery_dir/);
      assert.equal(turns.length,0);
      continue;
    }
    assert.equal(result.success,true,result.message);
    const initial=turns[0][0].content;
    const lines=initial.split('# 任务静态信息')[1].split('```')[1].trim().split('\n');
    const note=target?.kind==='ssh' ? '（属【目标环境】）' : '';
    assert.equal(lines.length,target ? 3 : 2);
    assert.ok(lines.at(-1).includes('交付目录'+note+'：`'+expected+'`'));
    if (target) assert.ok(lines[1].includes('项目主目录'+note+'：`'+(target===local ? project : target.ssh.directory || '~')+'`'));
    assert.ok(!initial.includes('[object Object]'));
    assert.equal(fixture.toolContext.runDir,dir);
    assert.ok(!('sessionDir' in fixture.toolContext));
    if (expected===output) assert.ok((await (await import('node:fs/promises')).stat(output)).isDirectory());
    if (target?.kind==='ssh') assert.ok(!initial.includes(output));
  }
});

const diffBlock = file=>'~~~diff\n--- a/'+file+'\n+++ b/'+file+'\n@@ -1 +1 @@\n-旧值\n+新值\n~~~';
test('SSH 差异由简报合并并在本机交付，重复核验仍返回原链接',async t=>{
  const dir=await setup(t);
  fixture.output=path.join(dir,'固定会话目录','output');
  const context={conversationId:'demo',finalOutputDir:dir,executionTarget:ssh};
  const chapter_content='核对完成\n'+diffBlock('测试 文件.ts')+'\n'+diffBlock('second.py');
  assert.ok((await authoritativeBriefWrite({chapter_title:'交付',chapter_content},context)).success);
  const first=await authoritativeBriefRead({},context);
  assert.ok(first.success,first.message);
  const md=first.data.markdown_content;
  const link=md.match(/\[查看变更\]\((file:[^)]+)\)/);
  assert.ok(link);
  assert.equal(md.match(/查看变更/g).length,1);
  assert.match(md,/核对完成/);
  assert.doesNotMatch(md,/旧值/);
  const dest=fileURLToPath(link[1]);
  assert.equal(path.dirname(dest),fixture.output);
  const patch=await readFile(dest,'utf8');
  assert.match(patch,/^-旧值$/m);
  assert.match(patch,/^\+新值$/m);
  assert.match(patch,/测试 文件\.ts/);
  assert.match(patch,/second\.py/);
  assert.equal((await authoritativeBriefRead({},context)).data.markdown_content,md);
});

test('无差异、坏块或无法写入时保留原文，本机简报不变',async t=>{
  const dir=await setup(t);
  for(const text of ['缺少原文','~~~diff\n非补丁\n~~~',diffBlock('x').replace('@@ -1','@@ -1,9')]){
    assert.equal(await deliverBriefDiff(text,dir),text);
  }
  const block=diffBlock('t');
  const occupied=path.join(dir,'occupied');
  await writeFile(occupied,'existing');
  assert.equal(await deliverBriefDiff(block,occupied),block);
  const local={finalOutputDir:dir};
  await authoritativeBriefWrite({chapter_title:'交付',chapter_content:block},local);
  const result=await authoritativeBriefRead({},local);
  assert.ok(result.data.markdown_content.includes(block));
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
