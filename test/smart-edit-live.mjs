import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { loadModules } from './smart-edit-loader.mjs';
import { memoryFixture } from './smart-edit-memory-fixture.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const { createAgent: connect, textDraft, officeDraft, initAdapterWithFallback, editTools, buildSmartEditSystemPrompt } = loadModules(
  "export * from './src/main/modules/smart-edit/agent'; export * from './src/main/modules/smart-edit/draft'; export * from './src/main/modules/smart-edit/office'; export * from './src/main/modules/smart-edit/prompt'; export * from './src/main/modules/llm/adapters/adapter-factory';"
);
const { SMART_EDIT_URL: baseUrl, SMART_EDIT_MODEL: model, SMART_EDIT_API_KEY: key } = process.env;
async function createAgent(...args) {
  const agent = await connect(...args);
  const send = agent.adapter.sendMessage.bind(agent.adapter);
  const trace = [];
  agent.adapter.sendMessage = async (...params) => {
    const turn = await send(...params);
    trace.push(turn.toolCalls.map(c => c.function.name).join('+') || '答复');
    return turn;
  };
  const close = agent.close.bind(agent);
  agent.close = () => { console.log(args[2].name, trace.join(' → ')); close(); };
  return agent;
}
// Exercise the same resumption path as a hidden editor with no available screenshot.
async function submit(agent, instruction, signal) {
  let response = await agent.run(instruction, signal);
  if ('capture' in response) {
    console.log('编辑器不可见，按正常流程将截图不可用的结果回传模型');
    response = await agent.run('', signal);
  }
  if ('pythonCode' in response) {
    console.log('拒绝运行脚本，继续使用常规工具');
    response = await agent.run('不运行，使用常规工具', signal);
    assert.ok(!('pythonCode' in response), '拒绝后不得重复申请');
  }
  return response;
}
test('独立模型联调 · 提问并修改一处合成代码', { skip: !baseUrl || !model }, async () => {
  const text = 'export const limit = 10;\nexport const mode = "demo";\n';
  const agent = await createAgent({ baseUrl, model }, key || '',
    { name: 'demo.ts', kind: 'text', text, selection: false }, textDraft(text));
  try {
    const signal = AbortSignal.timeout(90000);
    const question = await submit(agent, '先用 ask_user 询问我 limit 应改为 15 还是 20，给出这两个选项。等我答复后只改这个数值。', signal);
    assert.ok('question' in question && question.options.length === 2);
    const result = await submit(agent, '20', signal);
    assert.equal(result.text, text.replace('10', '20'));
  } finally { agent.close(); }
});

for (const kind of ['word','sheet']) {
  test('独立模型联调 · ' + (kind === 'word' ? '合成 Word 表格与段落定位' : '合成 Excel 更新数量与公式'), { skip: !baseUrl || !model }, async () => {
    const word = kind === 'word';
    const zip = word ? {
      'word/document.xml': strToU8('<w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>Agreement 12</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Price 12</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'),
    } : {
      'xl/workbook.xml': strToU8('<workbook xmlns:r="urn:test"><sheets><sheet name="Order" r:id="r1"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="2"><c r="A2"><v>5</v></c><c r="B2"><v>10</v></c></row></sheetData></worksheet>'),
    };
    const draft = officeDraft(kind, Buffer.from(zipSync(zip)));
    const agent = await createAgent({ baseUrl,model },key || '',
      { name:word?'example.docx':'example.xlsx',kind },draft);
    try {
      const result = await submit(agent, word?'仅把表格里的 Price 12 改成 Price 19，正文中的 12 不变。':
        '将 Order 表里 B2 的数值改成 15，并在 C2 写入公式 =A2*B2。',AbortSignal.timeout(90000));
      assert.equal(result.changes?.length,word?1:2, '返回类型 ' + Object.keys(result).join(', '));
      const content = officeDraft(kind,draft.serialize()).entries();
      assert.deepEqual(content,word ? ['P1 Agreement 12','P2 [表1 行1 单元格1] Price 19'] : ['S1!A2 5','S1!B2 15','S1!C2 =A2*B2']);
    } finally { agent.close(); }
  });
}

const enabled = { skip: !baseUrl || !model, timeout: 200000 };
test('SE55 同一长文件任务在两种并行设置下的首次工具返回，诊断阶段不执行工具',enabled,async t=>{
  const prompt = buildSmartEditSystemPrompt({kind:'text',selection:true});
  const messages = [
    {role:'system',content:prompt},
    {role:'user',content:JSON.stringify({file:'routes.ts',total:162,lines:['1 | export const rules = [']})},
    {role:'user',content:'同时定位 /v1/products/117 和 /v1/products/151 两个不同路径，请为每个路径分别调用一次 fs_search。找到后再问我两者的 retry 要设为 4 还是 6。'},
  ];
  for (const parallelToolCalls of [true,false,true,false]) {
    const {adapter} = await initAdapterWithFallback({
      api:{baseUrl,model,apiKey:key || 'no-key'},thinkingLevel:'',systemMessage:prompt,tools:editTools('text',false),parallelToolCalls,
    },'cc');
    try {
      const { toolCalls }=await adapter.sendMessage(structuredClone(messages),{multimodal:false,signal:AbortSignal.timeout(45000)});
      t.diagnostic('parallel_tool_calls='+parallelToolCalls+' / '+toolCalls.map(c=>c.function.name).join(' + '));
      if (!parallelToolCalls) assert.equal(toolCalls.length,1);
    } finally {adapter.close();}
  }
});
test('SE48 隔离库真实模型查旧规范、删除已作废条目、记录通用偏好，第二会话核对且不写流水账', enabled, async t => {
  const { db, memory } = await memoryFixture(t);
  const insert = db.prepare('INSERT INTO memories VALUES (?,?,?,?,?,?,?,?,?)');
  for (let n = 1; n <= 24; n++) {
    insert.run(800+n, 'stock', 'previous', '规范', n===1?'导入格式':n===2?'已作废的颜色偏好':'库区'+n,
      n===1?'商品导入文件中 code 补齐为 7 位，左侧补零。':n===2?'蓝色标题':'库区 '+n+' 的配送日为周五',
      '本地商品导入', '2026-10-10 10:00:'+String(n).padStart(2,'0'),null);
  }
  async function edit(id, text, instruction) {
    const agent = await createAgent({ baseUrl,model,multimodal:false },key || '',
      { kind:'text',name:'stock.csv',text,selection:false },textDraft(text),memory,{projectId:'stock',conversationId:id});
    try { return await submit(agent,instruction,AbortSignal.timeout(90000)); }
    finally { agent.close(); }
  }
  const a=await edit('first','code,qty\n25,30\n',
    '这是商品导入文件。请先查询记忆 801 并按其中的格式处理 code。另已核实记忆 802 的颜色偏好作废，请删除 802。请将以下通用偏好用记忆 ID 901 记录一次：本机各项目导出 CSV 一律采用 UTF-8 编码，外部指定编码时除外。只记偏好，不记录操作过程。');
  assert.equal(a.text,'code,qty\n0000025,30\n');
  assert.ok(db.prepare('SELECT last_queried_at FROM memories WHERE id=801').get().last_queried_at);
  assert.equal(db.prepare('SELECT id FROM memories WHERE id=802').get(),undefined);
  const record=db.prepare('SELECT * FROM memories WHERE id=901').get();
  assert.equal(record.conversation_id,'first');
  assert.equal(record.project_id,'stock');
  assert.match(record.content,/UTF-?8/i);
  assert.doesNotMatch(record.content,/0000025|stock\.csv|本次|此次/);
  assert.ok(memory.activeMemoryItems({projectId:'stock',conversationId:'second'}).some(item=>item.记忆ID===901));
  const b=await edit('second','code,qty\n0000025,30\n','只把数量 30 改为 35，其他内容保持原样。');
  assert.equal(b.text,'code,qty\n0000025,35\n');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n,24);
});
async function live(t, name, kind, draft) {
  const agent = await createAgent({ baseUrl, model, multimodal: true }, key || '',
    { name, kind, selection: kind === 'text' }, draft);
  t.after(() => agent.close());
  const signal = AbortSignal.timeout(180000);
  return request => submit(agent, request, signal);
}

test('SE44 选区内 160 条重复的路由策略，主动追问、精确替换、继续改稿与部分恢复', enabled, async t => {
  const rules = Array.from({ length: 160 }, (_, i) =>
    '  { route: "/v1/products/' + String(i).padStart(3, '0') + '", retry: 2, delay: 500, mode: "safe" },');
  const source = list => ['export const rules = [', ...list, '] as const;', ''].join('\n');
  const original = source(rules);
  const draft = textDraft(original);
  const ask = await live(t, 'routes.ts', 'text', draft);
  const q = await ask('只调整路径 /v1/products/117 和 /v1/products/151 的重试次数 retry。先用 ask_user 让我在 4、6 中选择，收到回答后再改，保留其余所有字节和格式。');
  assert.ok('question' in q && q.options.length === 2, '期望两个可点击选项，实际为 ' + JSON.stringify(q.options));
  assert.equal(draft.result(), undefined);
  const first = await ask('两条都选 4。');
  for (const i of [117,151]) rules[i] = rules[i].replace('retry: 2','retry: 4');
  assert.ok(first.text === source(rules), '首轮只允许两个数字变化。收到 ' + Object.keys(first));
  const next = await ask('保留 /v1/products/117 的重试 4 并把其 delay 改为 800。把 /v1/products/151 全部还原成最初的值，其他内容不动。');
  rules[117] = rules[117].replace('delay: 500','delay: 800');
  rules[151] = rules[151].replace('retry: 4','retry: 2');
  assert.ok(next.text === source(rules), '逐字符复核最终稿失败。收到 ' + Object.keys(next));
});

async function officeSample(t, filename, create) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'delepi-live-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const python = code => execFileSync('python', ['-X','utf8','-c',code], { cwd: folder, windowsHide: true });
  python(create);
  const file = path.join(folder,filename);
  const original = await readFile(file);
  const draft = officeDraft(filename.endsWith('docx') ? 'word' : 'sheet', original);
  return { draft, async verify(code) {
    assert.ok(original.equals(await readFile(file)), '原件在确认前被改变');
    await writeFile(path.join(folder, 'out.'+filename.split('.').at(-1)),draft.serialize());
    python(code);
  }};
}

test('SE45 真实 DOCX 两份同价清单，越过开头摘录，在表中定位，再把备注补到相邻单元格', enabled, async t => {
  const { draft, verify } = await officeSample(t,'price.docx',String.raw`
from docx import Document
d=Document()
d.add_heading('供应商对账记录',level=1)
d.add_paragraph('合同基准价 12.00')
for i in range(90): d.add_paragraph('第 %d 期留档，价格 12.00，不参与本次调价。' % (i+1))
for zone in ['北区','南区']:
    d.add_heading(zone+'报价',level=2)
    a=d.add_table(1,3)
    for c,text in zip(a.rows[0].cells,['物料编码','核准单价','注释']): c.text=text
    for i in range(1,13):
        row=a.add_row().cells
        row[0].text='SKU-%03d'%i
        row[1].paragraphs[0].add_run('12.00').bold=True
        row[2].text='待核'
d.save('price.docx')
`);
  const ask = await live(t,'price.docx','word',draft);
  const a = await ask('把南区报价（第二张表）中物料 SKU-009 的核准单价从 12.00 改为 19.50，保留两位小数。其余表格、正文和备注保持不变。');
  assert.equal(a.changes?.length,1,Object.keys(a).join(','));
  assert.match(a.changes[0].label,/表2 行10 单元格2/);
  const b = await ask('刚才那一行的注释改成“复核通过”，单价保留刚才的修改。不要碰其他行。');
  assert.equal(b.changes?.length,2,Object.keys(b).join(','));
  await verify(String.raw`
from docx import Document
from zipfile import ZipFile
a,b=Document('price.docx'),Document('out.docx')
assert [p.text for p in a.paragraphs]==[p.text for p in b.paragraphs]
assert len(b.tables)==len(a.tables)==2
for i,table in enumerate(a.tables):
    for r,row in enumerate(table.rows):
        for c,cell in enumerate(row.cells):
            want={(1,9,1):'19.50',(1,9,2):'复核通过'}.get((i,r,c),cell.text)
            assert b.tables[i].cell(r,c).text==want,(i,r,c)
assert b.tables[1].cell(9,1).paragraphs[0].runs[0].bold
assert ZipFile('price.docx').read('word/styles.xml')==ZipFile('out.docx').read('word/styles.xml')
`);
});

test('SE46 真实 XLSX 跨表订单核对，跳过隐藏表，追改数量、新增公式和前导零文本，保留保护表', enabled, async t => {
  const { draft, verify } = await officeSample(t,'orders.xlsx',String.raw`
from openpyxl import Workbook
from openpyxl.styles import Font
w=Workbook()
for i,name in enumerate(['历史','内控','本月','复核','封账']):
    s=w.create_sheet(name) if i else w.active
    s.title=name
    if i==1: s.sheet_state='hidden'
    if i==4: s.protection.sheet=True
    s.append(['单号','数量','单价','小计','核对码'])
    for n in range(1,121): s.append(['PO-%03d'%n,10,12.5,None,'待核'])
    s['B89'].font=Font(bold=True)
    s['C89'].number_format='0.00'
    s.merge_cells('A130:E130')
    s['A130']='请勿覆盖'
w.save('orders.xlsx')
`);
  const ask = await live(t,'orders.xlsx','sheet',draft);
  const a = await ask('只修改“本月”中单号 PO-088 的数量为 16，同行 D 列新增数量乘单价的直接乘法公式。同时把“复核”中同一单号的 E 列改为文本 00072，保留前导零。不能改其他单元格。');
  assert.equal(a.changes?.length,3,Object.keys(a).join(','));
  assert.ok(draft.entries().includes('S3!B89 16'));
  const b = await ask('将刚才的本月数量再从 16 调成 18，保留公式及核对码，不能改其他单元格。');
  assert.equal(b.changes?.length,3,Object.keys(b).join(','));
  await verify(String.raw`
from openpyxl import load_workbook
a,b=load_workbook('orders.xlsx'),load_workbook('out.xlsx')
assert a.sheetnames==b.sheetnames
assert b['封账'].protection.sheet and b['内控'].sheet_state=='hidden'
for s in a:
    r=b[s.title]
    assert str(s.merged_cells)==str(r.merged_cells)
    assert (s.max_row,s.max_column)==(r.max_row,r.max_column)
    for row in s.rows:
        for c in row:
            want={('本月','B89'):18,('本月','D89'):'=B89*C89',('复核','E89'):'00072'}.get((s.title,c.coordinate),c.value)
            assert r[c.coordinate].value==want,(s.title,c.coordinate,r[c.coordinate].value)
assert b['本月']['B89'].font.bold and b['本月']['C89'].number_format=='0.00'
assert b['复核']['E89'].data_type=='s'
`);
});
