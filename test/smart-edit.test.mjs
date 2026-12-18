import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { loadModules } from './smart-edit-loader.mjs';


test('SE24 临时目录只清理有有效归属标记且进程已退出的草稿', async t => {
  const root = await temp(t);
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  const make = async (pid, marker) => {
    const name = pid + '-' + randomUUID();
    await mkdir(path.join(root, name));
    if (marker) await writeFile(path.join(root, name, '.delepi-owner'), marker === 'ok' ? name : marker);
    await writeFile(path.join(root, name, 'draft.txt'), 'protected');
    return name;
  };
  const stale = await make(dead, 'ok');
  const keep = [await make(process.pid, 'ok'), await make(dead, ''), await make(dead, 'foreign'), await make('user', 'ok')];
  await cleanAbandonedDrafts(root);
  await cleanAbandonedDrafts(root);
  assert.deepEqual((await readdir(root)).sort(), keep.sort());
  for (const dir of keep) assert.equal(await readFile(path.join(root, dir, 'draft.txt'), 'utf8'), 'protected');
  await assert.rejects(readFile(path.join(root, stale, 'draft.txt')), /ENOENT/);
});

test('SE25 并发读取不同草稿，异常和成功均即时清理', async () => {
  const folders = [];
  const jobs = await Promise.allSettled(['甲','乙','丙'].map(content => withDraftFile([content], async (file,dir) => {
    folders.push(dir);
    assert.equal(await readFile(file, 'utf8'), content);
    if (content === '乙') throw Error('simulate abort');
    return content;
  })));
  assert.equal(new Set(folders).size, 3);
  assert.deepEqual(jobs.map(x=>x.status),['fulfilled','rejected','fulfilled']);
  for (const folder of folders) await assert.rejects(readdir(folder), /ENOENT/);
});

test('SE30 已停用时等待协议探查的草稿不可复活，也不发送文件正文', async t => {
  let release, started;
  const untilProbe = new Promise(resolve => started = resolve);
  const paused = new Promise(resolve => release = resolve);
  let prompts = 0;
  const server = createServer(async (req,res) => {
    let payload = '';
    for await (const chunk of req) payload+=chunk;
    if (JSON.parse(payload).delepi_protocol_probe) {
      started(); await paused;
    } else prompts++;
    res.writeHead(400).end();
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const s = service({ ...settings,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1' });
  const pending = s.handle(demo);
  await untilProbe;
  await s.handle({ action:'configure', settings:{ ...s.stored(),enabled:false } });
  release();
  assert.ok((await pending).error);
  assert.equal(prompts,0);
  assert.match((await s.handle({ action:'apply',id:demo.id })).error,/启用/);
});

test('SE31 只读段落和工作表保护，错误地址、无效数字、越界字段和还原原值', async t => {
  const dir = await temp(t);
  python(dir,[
    'from docx import Document','d=Document()', "d.add_paragraph('left\\tright')", "d.save('tab.docx')",
    'from openpyxl import Workbook','w=Workbook()', "w.active['B2']=7",
    "p=w.create_sheet('Protected')", "p['A1']='x'", 'p.protection.sheet=True', "w.save('guard.xlsx')",
  ].join('\n'));
  const d=officeDraft('word',await readFile(path.join(dir,'tab.docx')));
  assert.throws(()=>d.edit('edit_paragraphs',[{ id:'P1',text:'override' }]),/只读/);
  const s=officeDraft('sheet',await readFile(path.join(dir,'guard.xlsx')));
  const set=(address,value='1')=>s.edit('edit_cells',[{address,type:'number',value}]);
  for (const addr of ['S2!A1','S1!XFE1','S1!A1048577','S1!A0','S3!B2']) assert.throws(()=>set(addr));
  for (const invalid of ['Infinity','3.5.0','NaN','1e999']) assert.throws(()=>set('S1!A1',invalid));
  set('S1!B2','55');
  assert.match(s.result().changes[0].after,/55/);
  set('S1!B2','7');
  assert.equal(s.result(),undefined);
});

const electron = { app: { isPackaged: false, getPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: x => Buffer.from('fake:' + x), decryptString: x => x.toString().slice(5) } };
const { textDraft, officeDraft, createSmartEditService, executeEditTool, editTools, EditAgent, draftDiff, digest, gitAt, configManager, withDraftFile, cleanAbandonedDrafts } =
  loadModules(['config/config-manager', 'smart-edit/draft', 'smart-edit/office', 'smart-edit/service', 'smart-edit/tools', 'smart-edit/prompt', 'smart-edit/agent',
    'smart-edit/diff', 'smart-edit/temporary', 'project-files/common', 'project-files/version-store']
    .map(name => "export * from './src/main/modules/" + name + "';").join('\n'), { electron });
const signal = new AbortController().signal;
const source = { kind: 'text', name: 'demo.ts', selection: false, text: 'a = 1\nb = 2' };
const demo = { action: 'start', source, id: 'one', instruction: 'change a' };
const edit = { before: 'a = 1', after: 'a = 3' };
const settings = { enabled: true, model: 'editor-only', baseUrl: 'http://localhost:8123/v1' };
const service = (initial) => {
  let stored = initial;
  return { ...createSmartEditService(() => stored, value => stored = value, async () => 'data:image/jpeg;base64,QQ=='),
    stored: () => stored };
};
const call = (name, args) => ({ id: 'id_' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const response = (...calls) => ({ content: calls.length ? '' : '完成', toolCalls: calls });
const once = (steps, visual) => {
  const traces = [];
  const agent = new EditAgent({ sendMessage: async (history, opts) => {
    traces.push(structuredClone({ history, visual: opts.multimodal }));
    return steps.shift();
  }, close() {} }, textDraft(source.text), source.name, '编辑', visual);
  return { agent, traces };
};

test('SE01 独立配置默认关闭，启用需专用模型，密钥不回显，改地址不可复用', async () => {
  const s = service();
  assert.equal((await s.handle({ action: 'settings' })).settings.enabled, false);
  assert.match((await s.handle(demo)).error, /启用/);
  assert.match((await s.handle({ action: 'configure', settings: { ...settings, model: '' } })).error, /模型/);
  const out = await s.handle({ action: 'configure', settings, apiKey: 'example' });
  assert.equal(out.settings.hasKey, true);
  assert.equal(out.settings.multimodal, true);
  assert.ok(!JSON.stringify(out).includes('example') && !JSON.stringify(s.stored()).includes('example'));
  assert.match((await s.handle({ action: 'configure', settings: { ...settings, baseUrl: 'http://elsewhere.local' } })).error, /密钥/);
  const off = await s.handle({ action: 'configure', settings: { ...settings, enabled: false } });
  assert.equal(off.settings.hasKey, true);
  assert.match((await s.handle(demo)).error, /启用/);
});

test('SE02 精确匹配，整批回滚，空文稿、插入、删除和换行', () => {
  const d = textDraft('foo foo');
  assert.throws(() => d.edit('edit_file', [{ before: 'foo', after: '' }]), /多处/);
  assert.throws(() => d.edit('edit_file', [{ before: 'foo foo', after: 'abc' }, edit]), /原文/);
  assert.equal(d.result(), undefined);
  d.edit('edit_file', [{ before: 'foo foo', after: '' }, { before: '', after: '1\r\n2' }]);
  assert.equal(d.result().text, '1\n2');
  assert.throws(() => d.edit('edit_file', [{ before: '', after: 'x' }]));
  assert.throws(() => textDraft('x'.repeat(1048577)));
});

test('SE03 复用读取与搜索工具，传入任意路径仍只读最新草稿', async () => {
  const d = textDraft(source.text);
  await executeEditTool('edit_file', { edits: [edit] }, d, signal);
  const read = await executeEditTool('read_file', { path: 'package.json', start_line: 1, end_line: 1 }, d, signal);
  assert.ok(read.success);
  assert.match(JSON.stringify(read), /a = 3/);
  assert.doesNotMatch(JSON.stringify(read), /b = 2/);
  const found = await executeEditTool('fs_search', { directory: '/', content: 'b = 2' }, d, signal);
  assert.ok(found.success);
  assert.match(JSON.stringify(found), /b = 2/);
  assert.ok(!editTools('text', false).some(t => ['fs_append_text', 'get_editor_screenshot'].includes(t.function.name)));
});

test('SE04 提问、拒绝 Python、截图续接与工具结果配对', async () => {
  const { agent, traces } = once([
    response(call('ask_user', { question: '改为几？', options: ['3', '4'] })),
    response(call('run_with_python', { code: 'raise AssertionError()' })),
    response(call('get_editor_screenshot', {})),
    response(call('edit_file', { edits: [edit] })), response(),
  ], true);
  assert.deepEqual((await agent.run('改数值', signal)).options, ['3', '4']);
  assert.ok((await agent.run('3', signal)).pythonCode);
  assert.ok((await agent.run('不运行', signal)).capture);
  const result = await agent.run('', signal, 'data:image/jpeg;base64,QQ==');
  assert.equal(result.text, 'a = 3\nb = 2');
  assert.ok(traces[3].visual);
  assert.equal(traces[3].history.at(-1).content[1].type, 'image_url');
  assert.match(traces[2].history.at(-1).content, /拒绝/);
  assert.equal(traces[1].history.at(-1).tool_call_id, 'id_ask_user');
});

test('SE53 追问、截图或脚本夹在并行写入中，答复前不得修改草稿或记忆', async () => {
  const ask=call('ask_user',{question:'改多少？',options:['3','4']});
  const write=call('edit_file',{edits:[edit]});
  const memory=call('record_memories',{memories:[{id:1}]});
  const steps=[response(write,ask,memory),response(call('get_editor_screenshot',{}),write),
    response(memory,call('run_with_python',{code:'print(1)'})),response(ask),response(write),response()];
  const turns=[];
  let recorded=0;
  const agent=new EditAgent({sendMessage:async history=>{
    turns.push(structuredClone(history)); return steps.shift();
  },close(){}},textDraft(source.text),source.name,'编辑',true,{
    memoryTools:[memory],executeMemoryTool(){recorded++;},
  });
  assert.equal((await agent.run('先问我',signal)).question,'改多少？');
  assert.equal(recorded,0);
  assert.equal(agent.draft.result(),undefined);
  const rejected=turns[3].filter(m=>m.role==='tool');
  assert.deepEqual(rejected.map(m=>m.tool_call_id), [write.id,ask.id,memory.id,'id_get_editor_screenshot',write.id,memory.id,'id_run_with_python']);
  assert.ok(rejected.every(m=>m.content.includes('本批未执行')));
  assert.equal((await agent.run('3',signal)).text,'a = 3\nb = 2');
});

test('SE05 压缩从新草稿重建，不遗留孤立的调用或推理', async () => {
  const { agent, traces } = once([
    { ...response(call('edit_file', { edits: [edit] })), reasoning: 'X'.repeat(49000) }, response(),
  ]);
  assert.equal((await agent.run('测试压缩', signal)).text, 'a = 3\nb = 2');
  assert.deepEqual(traces[1].history.map(m => m.role), ['system', 'user']);
  assert.match(traces[1].history[1].content, /测试压缩.*a = 3/);
});

async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'delepi-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

test('SE06 内置 Git 对非仓库单文件比较，差异退出码 1 也是成功', async t => {
  const dir = await temp(t);
  await writeFile(path.join(dir, 'a'), 'one');
  await writeFile(path.join(dir, 'b'), 'two');
  assert.match((await gitAt(dir)(['diff', '--no-index', 'a', 'b'])).toString(), /-one/);
  assert.match(await draftDiff('样例.ts', 'one\n', 'two\n', signal), /--- a\/样例.ts\n\+\+\+ b\/样例.ts\n@@.*\n-one\n\+two/);
});

function python(cwd, code) {
  execFileSync('python', ['-X', 'utf8', '-c', code], { cwd, windowsHide: true });
}

test('SE07 多轮追问与批量失败交错，压缩后按最新草稿修正并继续编辑', async () => {
  const { agent, traces } = once([
    response(call('ask_user', { question: '改哪一项？', options: ['a','b'] })),
    response(call('edit_file', { edits: [edit, { before: 'absent', after: '' }] })),
    response(call('read_file', { start_line: 1 }), call('fs_search', { content: 'a = 1' })),
    { ...response(call('edit_file', { edits: [edit] })), reasoning: 'X'.repeat(50000) },
    response(call('ask_user', { question: '是否同步改 b？' })),
    response(call('edit_file', { edits: [{ before: 'b = 2', after: 'b = 4' }] })), response(),
    response(call('edit_file', { edits: [{ before: 'a = 3', after: 'a = 6' }] })), response(),
  ]);
  assert.equal((await agent.run('更改数值', signal)).question, '改哪一项？');
  assert.match((await agent.run('a 改为 3', signal)).question, /同步/);
  assert.match(traces[2].history.at(-1).content, /没有找到/);
  assert.match(traces[3].history.at(-2).content, /a = 1/);
  assert.match(traces[4].history[1].content, /更改数值.*改哪一项.*a 改为 3.*a = 3/);
  assert.equal((await agent.run('b 改为 4', signal)).text, 'a = 3\nb = 4');
  assert.equal((await agent.run('现在只把 a 改成 6', signal)).text, 'a = 6\nb = 4');
});

async function word(t) {
  const dir = await temp(t);
  python(dir, [
    'from docx import Document', 'd=Document()', 'p=d.add_paragraph()', "p.add_run('Order ').bold=True",
    "p.add_run('123').italic=True", "d.add_table(1,1).cell(0,0).text='table'", "d.save('demo.docx')",
  ].join('\n'));
  const file = path.join(dir, 'demo.docx');
  const bytes = await readFile(file);
  return { dir, file, bytes, source: { kind: 'word', name: 'demo.docx', file: { kind: 'local', path: file }, version: digest(bytes) } };
}

test('SE08 DOCX 修改段落和表格，保留原粗体、斜体与其他部件', async t => {
  const { dir, bytes } = await word(t);
  const draft = officeDraft('word', bytes);
  draft.edit('edit_paragraphs', [{ id: 'P1', text: 'Order 456' }, { id: 'P2', text: 'cell' }]);
  assert.equal(draft.result().changes.length, 2);
  await writeFile(path.join(dir, 'out.docx'), draft.serialize());
  python(dir, [
    'from docx import Document', 'from zipfile import ZipFile', "d=Document('out.docx')",
    "assert d.paragraphs[0].text=='Order 456' and d.tables[0].cell(0,0).text=='cell'",
    'assert d.paragraphs[0].runs[0].bold and d.paragraphs[0].runs[1].italic',
    "assert ZipFile('demo.docx').read('word/styles.xml')==ZipFile('out.docx').read('word/styles.xml')",
  ].join('\n'));
});

test('SE09 XLSX 跨表新增、公式、数值、清空、保留样式、拒绝外链与合并区域覆盖', async t => {
  const dir = await temp(t);
  python(dir, [
    'from openpyxl import Workbook', 'from openpyxl.styles import Font', 'w=Workbook()', 's=w.active',
    "s['A1']='SKU'", "s['B2']=1", "s['B2'].font=Font(bold=True)", "s.merge_cells('A5:C5')",
    "w.create_sheet('Notes')['A1']='before'", "w.save('demo.xlsx')",
  ].join('\n'));
  const d = officeDraft('sheet', await readFile(path.join(dir, 'demo.xlsx')));
  const cell = (address, type, value) => ({ address, type, value });
  assert.throws(() => d.edit('edit_cells', [cell('S1!B5', 'text', 'x')]));
  assert.throws(() => d.edit('edit_cells', [cell('S1!A2', 'formula', '=WEBSERVICE("url")')]));
  d.edit('edit_cells', [cell('S1!B2', 'number', '15'), cell('S1!A2', 'text', '001'), cell('S1!B3', 'formula', '=SUM(B1:B2)'),
    cell('S2!A1', 'clear', '')]);
  assert.match(d.result().changes[0].label, /B2/);
  await writeFile(path.join(dir, 'out.xlsx'), d.serialize());
  python(dir, [
    'from openpyxl import load_workbook', "w=load_workbook('out.xlsx')", 's=w.active',
    "assert s['B2'].value==15 and s['B2'].font.bold and s['A2'].value=='001'",
    "assert s['B3'].value=='=SUM(B1:B2)' and w['Notes']['A1'].value is None",
  ].join('\n'));
});

test('SE47 五表草稿跨批次修改、合并区失败、只读重试、恢复原值和序列化', async t => {
  const dir = await temp(t);
  python(dir, [
    'from openpyxl import Workbook','w=Workbook()', "w.active.title='订单'",
    "for name in ['归档','备份','审核','锁定']: w.create_sheet(name)",
    'for sheet in w:',
    "    sheet.merge_cells('A1:C1')", "    sheet['A1']='月报'",
    "    for i in range(2,152): sheet.append(['编码%03d'%i, 7, '=B%d*3'%i])",
    "w['锁定'].protection.sheet=True", "w['归档'].sheet_state='hidden'", "w.save('orders.xlsx')",
  ].join('\n'));
  const file=path.join(dir, 'orders.xlsx');
  const bytes=await readFile(file);
  const draft=officeDraft('sheet',bytes);
  const number=(address,value)=>({address,type:'number',value:String(value)});
  draft.edit('edit_cells',[number('S1!B119',32),{address:'S4!D119',value:'007',type:'text'}]);
  const first=draft.entries();
  for (const blocked of ['S3!C1','S2!A3','S5!B119','S4!XFE1']) {
    assert.throws(()=>draft.edit('edit_cells',[number('S1!B119',999), number('S3!G129',8),number(blocked,4)]));
    assert.deepEqual(draft.entries(),first);
    assert.equal(draft.result().changes.length,2);
  }
  draft.edit('edit_cells',[number('S1!B119',7),{address:'S4!D119',type:'clear',value:''},
    number('S3!G129',8),{address:'S3!F129',value:'=SUM(B129:C129)',type:'formula'}]);
  assert.equal(draft.result().changes.length,2);
  await writeFile(path.join(dir,'out.xlsx'), draft.serialize());
  assert.ok(bytes.equals(await readFile(file)));
  python(dir, [
    'from openpyxl import load_workbook',"a=load_workbook('orders.xlsx')","b=load_workbook('out.xlsx')",
    'for sheet in b:',
    '    for row in sheet:',
    '        for c in row:',
    "            want={('备份','G129'):8,('备份','F129'):'=SUM(B129:C129)'}.get((sheet.title,c.coordinate),a[sheet.title][c.coordinate].value)",
    '            assert want==c.value,(sheet.title,c.coordinate,want,c.value)',
    "assert b['审核'].max_column==3 and b['锁定'].protection.sheet and b['归档'].sheet_state=='hidden'",
  ].join('\n'));
});

async function fixture(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const body = JSON.parse(payload);
    if (body.delepi_protocol_probe) return res.writeHead(400).end();
    requests.push(body);
    const word = body.tools.some(t => t.function.name === 'edit_paragraphs');
    const tool = word ? call('edit_paragraphs', { edits: [{ id: 'P1', text: 'Order 456' }] }) : call('edit_file', { edits: [edit] });
    const first = body.messages.at(-1).role === 'user';
    const delta = first ? { role: 'assistant', reasoning_content: '摘要示例', tool_calls: [{ ...tool, index: 0 }] } : { role: 'assistant', content: '完成' };
    const choices = [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices, model: 'editor-only' }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const session = service({ ...settings, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' });
  t.after(session.close);
  return { ...session, requests };
}

test('SE10 IPC 文本从草稿到应用，禁止并发、重复应用和停用后继续', async t => {
  const s = await fixture(t);
  const running = s.handle(demo);
  assert.match((await s.handle(demo)).error, /正在处理/);
  const result = await running;
  assert.match(result.patch ?? result.error, /a = 3/);
  assert.ok(s.requests.every(req => req.model === settings.model));
  assert.equal((await s.handle({ action: 'apply', id: demo.id })).text, 'a = 3\nb = 2');
  assert.match((await s.handle({ action: 'apply', id: demo.id })).error, /失效/);
  await s.handle(demo);
  await s.handle({ action: 'configure', settings: { ...s.stored(), enabled: false } });
  assert.match((await s.handle({ action: 'apply', id: demo.id })).error, /启用/);
});

test('SE11 Office 预览与放弃不落盘，外部改动拒绝覆盖，确认后保存', async t => {
  const w = await word(t);
  const s = await fixture(t);
  const req = { ...demo, source: w.source };
  const draft = await s.handle(req);
  assert.match(draft.patch ?? draft.error, /段落 1.*Order 456/);
  assert.deepEqual(await readFile(w.file), w.bytes);
  await s.handle({ action: 'cancel', id: demo.id });
  assert.deepEqual(await readFile(w.file), w.bytes);
  await s.handle(req);
  await writeFile(w.file, 'external');
  assert.match((await s.handle({ action: 'apply', id: demo.id })).error, /已更改/);
  assert.equal(await readFile(w.file, 'utf8'), 'external');
  assert.match((await s.handle(req)).error, /已更改/);
  await writeFile(w.file, w.bytes);
  await s.handle(req);
  assert.ok((await s.handle({ action: 'apply', id: demo.id })).done);
  assert.match(officeDraft('word', await readFile(w.file)).entries()[0], /456/);
});

test('SE54 同进程交错三类 Chat Completions 实例，关闭并行只对智能编辑生效', async t => {
  const {initAdapterWithFallback}=loadModules("export * from './src/main/modules/llm/adapters/adapter-factory';",{electron});
  const fixtureServer=await fixture(t);
  const api={baseUrl:fixtureServer.stored().baseUrl,model:'test',apiKey:'local'};
  const adapters=[];
  for(const override of [{},{parallelToolCalls:false},{parallelToolCalls:true}]) {
    const {adapter}=await initAdapterWithFallback({api,thinkingLevel:'',systemMessage:'test',
      tools:editTools('text',false),...override},'cc');
    t.after(()=>adapter.close());
    adapters.push(adapter);
  }
  for(const index of [0,1,2,0]) {
    await adapters[index].sendMessage([{role:'user',content:'test'}],{multimodal:false});
    const body=fixtureServer.requests.at(-1);
    assert.equal(body.parallel_tool_calls,index!==1);
    const ask=body.tools.find(tool=>tool.function.name==='ask_user').function;
    assert.deepEqual(ask.parameters.required,['question','options']);
  }
  assert.equal(fixtureServer.requests.length,4);
});

test('SE20 旧配置里的协议不影响固定接口。保存和读取均不再携带协议字段',async t=>{
  const server=await fixture(t);
  const s=service({...server.stored(),protocol:'responses',parallel_tool_calls:true});
  t.after(s.close);
  const read=await s.handle({action:'settings'});
  assert.ok(!('protocol' in read.settings) && !('parallel_tool_calls' in read.settings));
  assert.match((await s.handle(demo)).patch,/a = 3/);
  assert.equal(server.requests.length,2);
  assert.ok(server.requests.every(body=>Array.isArray(body.messages) && body.parallel_tool_calls===false));
  await s.handle({action:'configure',settings:{...read.settings,protocol:'responses'}});
  assert.ok(!('protocol' in s.stored()));
});

test('SE21 Python 获准后使用既有运行器核算，回到编辑工具生成差异', async () => {
  const old = configManager.getSettings;
  configManager.getSettings = () => ({ useBuiltinPython: false, customPythonPath: execFileSync('python', ['-c', 'import sys; print(sys.executable)']).toString().trim() });
  try {
    const { agent, traces } = once([
      response(call('run_with_python', { code: "print(sum(int(x.split('=')[1]) for x in open('draft.txt', encoding='utf8')))" })),
      response(call('edit_file', { edits: [edit] })), response(),
    ]);
    const result = await agent.run('计算 a、b 之和写入 a', signal);
    assert.match(result.pythonCode, /draft.txt/);
    assert.equal(agent.draft.result(), undefined);
    const draft = await agent.run('允许本次运行', signal, undefined, true);
    const output = JSON.parse(traces[1].history.at(-1).content);
    assert.ok(output.success, JSON.stringify(output));
    assert.equal(output.data.stdout.trim(), '3');
    assert.equal(draft.text, 'a = 3\nb = 2');
  } finally { configManager.getSettings = old; }
});

test('SE32 CC 七档透传及展示开关互相独立，回传历史始终完整', async t => {
  const s = await fixture(t);
  for (const thinkingLevel of ['', 'minimal','low','medium','high','xhigh','max']) {
    for (const showThinking of [true,false]) {
      await s.handle({action:'configure',settings:{...s.stored(), thinkingLevel,showThinking}});
      const result = await s.handle(demo);
      assert.match(result.patch ?? result.error, /a = 3/);
      assert.equal(s.requests.at(-1).reasoning_effort, thinkingLevel || undefined);
      assert.deepEqual(s.requests.slice(-2).map(req=>req.parallel_tool_calls), [false,false]);
      assert.equal(s.requests.at(-1).messages.at(-2).reasoning_content,'摘要示例');
      assert.equal(result.thinking,showThinking ? '摘要示例' : undefined);
      await s.handle({action:'cancel',id:demo.id});
    }
  }
});

test('SE22 同一文件两份草稿，先接受一份再提交过期版本', async t => {
  const w = await word(t);
  const s = await fixture(t);
  const first = { ...demo, source: w.source };
  const second = { ...first, id: 'two' };
  const [a,b] = await Promise.all([s.handle(first), s.handle(second)]);
  assert.ok(a.patch && b.patch);
  assert.ok((await s.handle({ action:'apply', id: 'two' })).done);
  const latest = await readFile(w.file);
  assert.match((await s.handle({ action:'apply', id: 'one' })).error, /已更改/);
  assert.deepEqual(await readFile(w.file), latest);
});

test('SE23 大于 1 MB 的 Word 保留媒体，多轮改稿后确认，批次部分无效整批回滚', async t => {
  const w = await word(t);
  python(w.dir, "import os,zipfile;z=zipfile.ZipFile('demo.docx','a');z.writestr('word/media/test.bin',os.urandom(1100000));z.close()");
  const bytes = await readFile(w.file);
  const d = officeDraft('word',bytes);
  d.edit('edit_paragraphs',[{ id:'P2',text:'after' }]);
  assert.throws(()=>d.edit('edit_paragraphs',[{ id:'P1',text:'changed' },{ id:'P999',text:'missing' }]));
  assert.equal(d.result().changes.length,1);
  assert.equal(d.result().changes[0].before,'table');
  const s = await fixture(t);
  const r = await s.handle({ ...demo, source: { ...w.source, version: digest(bytes) } });
  assert.match(r.patch,/456/);
  assert.ok((await s.handle({action:'apply',id:demo.id})).done);
  const after = await readFile(w.file);
  const {unzipSync}=await import('fflate');
  assert.deepEqual(unzipSync(after)['word/media/test.bin'],unzipSync(bytes)['word/media/test.bin']);
});

