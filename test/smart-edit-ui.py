"""Exercise the actual React editor, assistant settings and Word viewer with synthetic IPC."""
import os
import json
import subprocess
import tempfile
from pathlib import Path
from docx import Document
from docx.shared import RGBColor
from openpyxl import Workbook, load_workbook
from playwright.sync_api import sync_playwright, expect

ENTRY = r"""
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider } from 'antd';
import { AssistantSettingsTab } from './src/renderer/components/AssistantSettingsTab';
import TextEditor from './src/renderer/components/TextEditor';
import { FileViewer, useFileViewer } from './src/renderer/components/FileViewer';
import { SmartEditOrigin } from './src/renderer/lib/smart-edit-origin';
import './src/renderer/styles/workspace.css';
const file={name:'demo.ts',target:'C:/demo.ts'};
const text=['export const limit = 10;', 'export const mode = "demo";', '',
  'type Order = {', '  code: string;', '  quantity: number;', '  price: number;', '};', '',
  'export function summary(orders: Order[]) {', '  const visible = orders.slice(0, limit);',
  '  const total = visible.reduce(', '    (sum, o) => sum + o.price * o.quantity,', '    0,', '  );',
  '  return {', '    total,', '    count: visible.length,', '    remaining: orders.length - visible.length,', '  };', '}', '',
  'export function findByCode(orders: Order[], code: string) {', '  return orders.find(order => order.code === code);', '}'].join('\n');
let settings = {enabled: false, multimodal: true, model:'', baseUrl:'', hasKey:false, thinkingLevel:'', showThinking:false};
let current = text, next, mcpConfig='';
window.calls=[];
function Files() {
  const view = useFileViewer();
  window.liveOffice = (name,target)=>view({name,target});
  window.previewOffice = (name, data, updated)=>{
    window.officeBytes = new Uint8Array(data).buffer;
    window.updatedBytes = new Uint8Array(updated).buffer;
    window.officeName = name;
    window.officeApplied = 0;
    view({name,target:name,remote:{kind:'ssh',relative:name,target:{host:'office.test'}}});
  };
  return null;
}
window.electronAPI = { projectFiles: {
  preview: async()=>({data:window.officeBytes}),
  readText: async()=>({text,version:'v1'}),
  saveText: async(file, data)=>{ window.saved=data.text;return {version:'v2'} },
  smartEdit: async r=>{
    calls.push(r.action);
    if(r.action==='settings')return {settings};
    if(r.action==='configure'){
      if(r.mcpConfig!==undefined)mcpConfig=r.mcpConfig;
      settings={...r.settings,hasMcp:!!mcpConfig};return {settings}
    }
    if(r.action==='mcpConfig')return {mcpConfig};
    if(r.action==='testMcp')return {mcpTools:['pricing / lookup']};
    if(r.action==='cancel')return {done:true};
    if(window.officeName) {
      if(r.action==='apply'){window.officeApplied++;window.officeBytes=window.updatedBytes;return {done:true}}
      if(r.action==='start'){
        window.source=r.source;
        return {question:'需要调整哪一份记录？',options:['本期明细','往期备份']};
      }
      const word=source.kind==='word';
      const change=word?{label:'段落 2',before:'Order 456',after:'Order 789'}:{label:'订单!B2',before:'数值 12',after:'数值 19'};
      return {summary:'已更新本期明细',changes:[change],patch:'@@ -1 +1 @@\n-'+change.before+'\n+'+change.after+'\n'};
    }
    if(r.action==='apply')return {done:true,text:next};
    if(r.action==='start'){current=r.source.text;window.scope=r.source.selection;window.originAtStart=r.origin;}
    if(r.instruction==='late')return new Promise(resolve=>window.release=()=>resolve({summary:'expired',patch:'@@ -1 +1 @@\n-1\n+999'}));
    if(r.instruction==='long')return {summary:'复核长文档',patch:'@@ -1,250 +1,250 @@\n'+('-old_value\n+new_value\n').repeat(250)};
    if(r.instruction==='ask')return {question:'修改为多少？',options:['20','30']};
    if(r.instruction==='pricing')return {question:'允许调用 pricing / lookup？',options:[],mcpArgs:'{"sku":"P42"}'};
    if(r.action==='reply' && r.approveMcp){window.allowed=true;r.instruction='19'}
    if(r.instruction==='wait')return new Promise(()=>{});
    if(r.instruction==='clarify')return {question:'需要调整哪个范围？',options:['只改第一行','只改第二行']};
    next=current.replace('10',r.instruction);
    return {summary:'已更新上限',thinking:settings.showThinking?'模型返回摘要示例':undefined,patch:'--- a/demo.ts\n+++ b/demo.ts\n@@ -1 +1 @@\n-'+current.split('\n')[0]+'\n+'+next.split('\n')[0]+'\n'};
  }
}};
const root=createRoot(document.getElementById('root'));
window.renderPage = (page,data) => root.render(<ConfigProvider theme={{token:{motion:false}}}><App message={{duration:.15}}>
  <SmartEditOrigin.Provider value={{projectId:data?.project,conversationId:data?.conversation}}>
  {page==='settings'?<div className="settings-host" style={{width:'min(100%, 38rem)'}}><AssistantSettingsTab effortOptions={[{value:'',label:'默认'},{value:'high',label:'high'}]}/></div>:
  page==='office'?<FileViewer conversationId="preview" projectId="p" onDock={()=>{}} onQuote={(_,text)=>window.quote=text}><Files/></FileViewer>:
  <div style={{height:'97vh'}}><TextEditor file={file} guard={{current:null}} heading={<strong>demo.ts</strong>}
    onClose={()=>{}} docked wide={false} onToggle={()=>{}} /></div>}
  </SmartEditOrigin.Provider>
</App></ConfigProvider>);
renderPage('editor');
"""

with tempfile.TemporaryDirectory(prefix='delepi-editor-ui-') as name, sync_playwright() as pw:
    folder = Path(name)
    out = Path(os.environ.get('SMART_EDIT_SHOTS', name))
    script = """require('esbuild').buildSync({stdin:{contents:require('fs').readFileSync(0,'utf8'),loader:'tsx',resolveDir:process.cwd()},
bundle:true,define:{'process.env.NODE_ENV':'"production"','import.meta.url':'"file:///test/"'},outfile:process.argv[1],jsx:'automatic',platform:'browser',loader:{'.woff2':'dataurl'}})"""
    subprocess.run(['node', '-e', script, str(folder/'client.js')], input=ENTRY.encode(), check=True)
    (folder/'index.html').write_text('<meta charset="utf-8"><link rel="stylesheet" href="client.css"><div id="root"></div><script src="client.js"></script>', encoding='utf8')
    browser = pw.chromium.launch(headless=True, env={k:v for k,v in os.environ.items() if not k.startswith('SMART_EDIT_')})
    p = browser.new_page(viewport={'width': 940, 'height': 780})
    errors = []
    p.on('pageerror', lambda e: errors.append(str(e)))
    p.set_default_timeout(10000)
    p.goto((folder/'index.html').as_uri())
    l = p.locator
    btn = lambda name: p.get_by_role('button', name=name, exact=True)
    expect(l('.cm-content')).to_be_visible()
    expect(l('.smart-panel')).to_have_count(0)
    p.evaluate("renderPage('settings')")
    expect(p.get_by_role('switch', name='多模态模型')).to_be_checked()
    expect(l('#edit-protocol')).to_have_count(0)
    l('#edit-url').fill('http://localhost:8000/v1')
    l('#edit-model').fill('editor-only')
    p.get_by_role('switch', name='显示思考').click()
    l('#edit-effort').click()
    l('.ant-select-item-option').filter(has_text='high').click()
    btn('保存并启用').click()
    expect(p.get_by_role('switch',name='启用智能编辑')).to_be_checked()
    expect(l('.ant-message-notice')).to_have_count(0)
    l('.assistant-settings').screenshot(path=str(out/'settings.png'))
    l('.assistant-mcp summary').click()
    mcp=l('[aria-label="MCP 配置"]')
    sample='{"mcpServers":{"pricing":{"url":"http://localhost:3000/mcp"}}}'
    mcp.fill(sample)
    btn('测试连接').click()
    expect(l('.assistant-mcp')).to_contain_text('pricing / lookup')
    btn('保存配置').click()
    expect(mcp).to_be_hidden()
    l('.assistant-mcp summary').click()
    expect(mcp).to_have_value(sample)
    expect(l('.ant-message-notice')).to_have_count(0)
    l('.assistant-settings').screenshot(path=str(out/'mcp.png'))
    p.evaluate("renderPage('editor')")
    box = l('[aria-label="编辑要求"]')
    expect(box).to_be_visible()
    def no_editor_frame():
        box.focus()
        for area in [l('.smart-panel'), box]:
            expect(area).to_have_css('box-shadow','none')
            expect(area).to_have_css('border-left-width','0px')
            expect(area).to_have_css('outline-width','0px')
    no_editor_frame()
    p.screenshot(path=str(out/'idle.png'))
    def submit(s):
        box.fill(s)
        box.press('Enter')
    submit('pricing')
    expect(l('.smart-question pre')).to_contain_text('P42')
    expect(box).to_have_count(0)
    assert not p.evaluate('!!window.allowed')
    btn('允许本次运行').click()
    expect(l('.diff-add')).to_contain_text('19')
    assert p.evaluate('!!window.allowed')
    btn('放弃草稿').click()
    expect(l('.cm-content')).to_contain_text('10')
    p.evaluate('calls.length=0')
    print('SE60 MCP settings and approval OK')
    submit('ask')
    btn('收起智能编辑').click()
    expect(l('.smart-panel')).to_be_hidden()
    btn('智能编辑').click()
    expect(l('.smart-question')).to_contain_text('修改为多少')
    btn('20').click()
    expect(l('.smart-thinking summary')).to_be_visible()
    expect(l('.smart-thinking div')).to_be_hidden()
    l('.smart-thinking summary').click()
    expect(l('.smart-thinking div')).to_contain_text('模型返回摘要示例')
    l('.smart-thinking summary').click()
    expect(l('.diff-add')).to_contain_text('20')
    expect(l('.cm-content')).to_contain_text('10')
    btn('收起智能编辑').click()
    btn('关闭编辑器').click()
    expect(l('.ant-modal-confirm-title')).to_have_text('放弃智能编辑草稿？')
    btn('继续编辑').click()
    btn('智能编辑').click()
    expect(l('.diff-add')).to_contain_text('20')
    assert p.evaluate("!calls.includes('cancel')")
    p.screenshot(path=str(out/'draft.png'))
    submit('30')
    expect(l('.diff-add')).to_contain_text('30')
    expect(l('.smart-thinking')).to_have_count(1)
    expect(l('.smart-thinking div')).to_be_hidden()
    p.set_viewport_size({'width': 380, 'height': 660})
    expect(btn('应用到编辑器')).to_be_visible()
    assert l('.smart-panel').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
    p.screenshot(path=str(out/'narrow.png'))
    l('.smart-toolbar .ant-select').click()
    l('.ant-select-item-option').first.click()
    expect(btn('应用到编辑器')).to_have_count(0)
    expect(l('.diff-add')).to_contain_text('20')
    expect(l('.smart-thinking')).to_have_count(1)
    l('.smart-toolbar .ant-select').click()
    l('.ant-select-item-option').last.click()
    expect(btn('应用到编辑器')).to_be_visible()
    expect(l('.smart-thinking')).to_have_count(1)
    btn('放弃草稿').click()
    assert p.evaluate("calls.filter(v=>v==='cancel').length===1")
    expect(l('.cm-content')).to_contain_text('10')
    submit('wait')
    btn('停止').click()
    expect(box).to_be_visible()
    p.set_viewport_size({'width': 940, 'height': 780})
    l('.cm-content').click()
    p.keyboard.press('Control+Home')
    p.keyboard.press('Shift+End')
    submit('40')
    expect(l('.diff-add')).to_contain_text('40')
    assert p.evaluate('window.scope')
    btn('应用到编辑器').click()
    expect(l('.cm-content')).to_contain_text('40')
    expect(l('.cm-content')).to_contain_text('mode')
    assert not p.evaluate('!!window.saved')
    btn('智能编辑').click()
    btn('上次差异').click()
    expect(l('.smart-thinking')).to_have_count(0)
    expect(l('.diff-add')).to_contain_text('40')
    btn('返回编辑').click()
    btn('撤销').click()
    expect(l('.cm-content')).to_contain_text('10')
    submit('50')
    l('.cm-content').click()
    p.keyboard.press('Control+End')
    p.keyboard.type('x')
    btn('应用到编辑器').click()
    expect(l('.smart-error')).to_contain_text('已变化')
    expect(l('.cm-content')).to_contain_text('x')
    print('SE12-SE15, SE33 settings, draft, narrow, cancel, stop, selection, apply, undo, history, thinking and conflict OK')
    btn('放弃草稿').click()
    p.evaluate("renderPage('editor',{project:'A',conversation:'one'})")
    submit('late')
    expect(btn('停止')).to_be_visible()
    btn('停止').click()
    submit('clarify')
    assert p.evaluate("window.originAtStart.projectId==='A'")
    p.evaluate("renderPage('editor',{project:'B',conversation:'two'}); window.release()")
    expect(l('.smart-question')).to_contain_text('哪个范围')
    expect(l('.smart-review')).to_have_count(0)
    submit('60')
    expect(l('.diff-add')).to_contain_text('60')
    assert p.evaluate("window.originAtStart.conversationId==='one'")
    btn('放弃草稿').click()
    submit('long')
    expect(l('.smart-review .ant-pagination')).to_be_visible()
    assert p.evaluate("window.originAtStart.projectId==='B' && window.originAtStart.conversationId==='two'")
    p.set_viewport_size({'width': 1120, 'height': 720})
    for width,height in [(330,460),(580,360),(1024,670)]:
        p.evaluate("([w,h])=>{let e=document.querySelector('.text-editor').parentElement;e.style.width=w+'px';e.style.height=h+'px'}", [width,height])
        p.wait_for_timeout(200)
        assert l('.smart-panel').evaluate('e=>e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+1')
        assert l('.smart-review').evaluate('e=>e.clientHeight>0 && e.scrollHeight>e.clientHeight')
        assert btn('应用到编辑器').evaluate("e=>e.getBoundingClientRect().bottom<=e.closest('.smart-panel').getBoundingClientRect().bottom")
        if width == 330: l('.text-editor').screenshot(path=str(out/'split.png'))
    btn('放弃草稿').click()
    submit('ask')
    btn('结束本次编辑').click()
    expect(l('.smart-question')).to_have_count(0)
    submit('75')
    expect(l('.diff-add')).to_contain_text('75')
    p.evaluate("electronAPI.projectFiles.smartEdit({action:'configure',settings:{enabled:false}});window.dispatchEvent(new Event('smart-edit-configured'))")
    expect(l('.smart-panel')).to_have_count(0)
    expect(l('.smart-trigger')).to_have_count(0)
    expect(l('.cm-content')).to_contain_text('10')
    print('SE19, SE26-SE29 stale reply, conversation scope, panel sizes, collapse, guard, question reset, disable OK')

    p.evaluate("electronAPI.projectFiles.smartEdit({action:'configure',settings:{enabled:true}});renderPage('office')")
    p.wait_for_function('!!window.previewOffice')
    def preview(name, updated):
        p.evaluate("a=>previewOffice(...a)", [name,list((folder/name).read_bytes()),list((folder/updated).read_bytes())])
        expect(box).to_be_visible()
        expect(l('.smart-office')).to_contain_text('智能编辑')
        no_editor_frame()
        for enabled in (False,True):
            p.evaluate("""async enabled=>{
              const {settings}=await electronAPI.projectFiles.smartEdit({action:'settings'});
              await electronAPI.projectFiles.smartEdit({action:'configure',settings:{...settings,enabled}});
              window.dispatchEvent(new Event('smart-edit-configured'));
            }""",enabled)
            if enabled:
                expect(box).to_be_visible()
            else:
                expect(l('.smart-office, .smart-panel, .smart-trigger, [aria-label="编辑要求"]')).to_have_count(0)
    def fits(selector):
        p.wait_for_timeout(160)
        measurements=l(selector).evaluate("""e=>{
          const modal=e.closest('.office-viewer').getBoundingClientRect();
          const outer=e.closest('.file-preview'), area=outer.getBoundingClientRect(), body=e.getBoundingClientRect();
          return [innerWidth,innerHeight,modal.top,modal.bottom,area.bottom-body.bottom,body.height,outer.scrollWidth-outer.clientWidth];
        }""")
        w,h,top,bottom,gap,height,overflow=measurements
        assert top>=0 and bottom<=h+1 and 0<=round(gap)<=2 and height>0 and overflow<=1, measurements
        if l('.office-diff-row').count():
            assert l('.office-diff-row').first.evaluate("""e=>{
              const [pos,old,value]=Array.from(e.children,c=>c.getBoundingClientRect());
              return old.right<=value.left && old.top===value.top && value.right<=e.getBoundingClientRect().right+1 &&
                (e.clientWidth<450 ? pos.bottom<=old.top : pos.right<=old.left);
            }""")
        return height
    d = Document()
    d.add_heading('Operations  /  December 2026', level=1)
    para = d.add_paragraph()
    run = para.add_run('Order ')
    run.bold = True
    run.font.color.rgb = RGBColor.from_string('1353A4')
    para.add_run('456').italic = True
    d.add_paragraph('Delivery schedule and quantities for the monthly warehouse reconciliation.')
    table = d.add_table(1,3)
    table.style = 'Light Shading Accent 1'
    for cell,label in zip(table.rows[0].cells,['Shipment', 'Warehouse', 'Units']): cell.text = label
    for i in range(24):
        for cell, label in zip(table.add_row().cells,['PO-%04d'%(200+i),['North','South'][i%2], str(4+i*3)]):
            cell.text=label
    d.save(folder/'styled.docx')
    para.runs[1].text='789'
    d.save(folder/'changed.docx')
    preview('styled.docx','changed.docx')
    frame = p.frame_locator('iframe.word-pages')
    expect(frame.locator('section.docx')).to_be_visible()
    expect(frame.locator('td')).to_have_count(75)
    expect(frame.get_by_text('Order',exact=True)).to_have_css('font-weight','700')
    expect(frame.get_by_text('456',exact=True)).to_have_css('font-style','italic')
    p.get_by_placeholder('查找原文').fill('Order 456')
    expect(l('.word-find')).to_contain_text('1 / 1')
    idle_height=fits('.word-pages')
    assert idle_height > p.viewport_size['height']*.6
    p.screenshot(path=str(out/'word.png'))
    submit('核对单号')
    btn('本期明细').click()
    expect(l('.diff-add')).to_contain_text('789')
    assert p.evaluate("source.kind==='word' && source.version.length===64")
    assert fits('.word-pages') < idle_height
    l('.file-viewer .ant-modal-close').click()
    btn('继续编辑').click()
    expect(l('.diff-add')).to_contain_text('789')
    btn('收起智能编辑').click()
    assert fits('.word-pages') > idle_height
    btn('智能编辑').click()
    for w,h in [(410,650),(860,490),(1230,860)]:
        p.set_viewport_size({'width':w,'height':h})
        assert fits('.word-pages')>h*.17
    p.screenshot(path=str(out/'word-review.png'))
    btn('应用并保存到远端').click()
    expect(frame.get_by_text('789',exact=True)).to_be_visible()
    assert p.evaluate("window.officeApplied===1")
    l('.file-viewer .ant-modal-close').click()
    expect(l('.file-viewer')).to_have_count(0)
    book=Workbook()
    sheet=book.active
    sheet.title='订单'
    sheet.append(['编码','数量','单价','仓库','状态'])
    for i in range(1,121):
        sheet.append(['P-%03d'%i, 11+i, 18.5, '华东' if i%2 else '华南','待复核'])
    book.create_sheet('备份')['B2']=12
    book.save(folder/'orders.xlsx')
    sheet['B2']=19
    book.save(folder/'changed.xlsx')
    preview('orders.xlsx','changed.xlsx')
    expect(l('[data-address=B2]')).to_have_text('12')
    assert fits('.sheet-scroll')>400
    submit('核对数量')
    btn('本期明细').click()
    expect(l('.diff-add')).to_contain_text('19')
    assert p.evaluate("source.kind==='sheet' && source.version.length===64")
    for w,h in [(450,680),(892,540),(1100,760)]:
        p.set_viewport_size({'width':w,'height':h})
        assert fits('.sheet-scroll')>h*.1
    p.screenshot(path=str(out/'sheet.png'))
    l('[data-address=B2]').click()
    btn('引用单元格').click()
    btn('继续编辑').click()
    expect(l('.diff-add')).to_contain_text('19')
    btn('放弃草稿').click()
    assert p.evaluate('!window.quote && window.officeApplied===0')
    expect(l('[data-address=B2]')).to_have_text('12')
    submit('确认修改')
    btn('本期明细').click()
    btn('应用并保存到远端').click()
    expect(l('[data-address=B2]')).to_have_text('19')
    assert p.evaluate("window.officeApplied===1")
    assert not errors, errors
    print('SE16, SE49, SE50, SE56 full preview, disable, focus, responsive sizing, draft, guards, apply and reload OK')
    if os.environ.get('SMART_EDIT_UI_LIVE')=='1':
        l('.file-viewer .ant-modal-close').click()
        expect(l('.file-viewer')).to_have_count(0)
        p.set_default_timeout(120000)
        with subprocess.Popen(['node','test/smart-edit-ui-live.mjs',name],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                              text=True,encoding='utf8') as server:
            def bridge(data):
                server.stdin.write(json.dumps(data)+'\n')
                server.stdin.flush()
                for line in server.stdout:
                    if line.startswith('REPLY '):
                        result=json.loads(line[6:])
                        print('IPC', data['action'],list(result))
                        return result
                raise RuntimeError('智能编辑进程已退出')
            p.expose_function('liveRequest',bridge)
            # Chromium disallows local file XHR. Route just the two synthetic inputs to their current bytes.
            p.expose_function('fixtureBytes',lambda: list(path.read_bytes()))
            p.evaluate(r"""async ()=>{
              const open=XMLHttpRequest.prototype.open;
              XMLHttpRequest.prototype.open=function(method,url,...args){
                if (url.startsWith('file:') && /\.(docx|xlsx)$/.test(url)) url=window.fixtureUrl;
                return open.call(this,method,url,...args);
              };
              window.reloadFixture=async ()=>{
                if(window.fixtureUrl) URL.revokeObjectURL(window.fixtureUrl);
                window.fixtureUrl=URL.createObjectURL(new Blob([new Uint8Array(await window.fixtureBytes())]));
              };
              electronAPI.projectFiles.smartEdit=async request=>{
                const result=await liveRequest(request);
                if(request.action==='apply' && result.done) await reloadFixture();
                return result;
              }
            }""")
            def live_preview(file):
                global path
                path=folder/file
                p.evaluate('reloadFixture()')
                p.evaluate('a=>liveOffice(...a)',[file,str(path)])
                expect(box).to_be_visible(timeout=12000)
                return path, path.read_bytes()
            path, before=live_preview('styled.docx')
            expect(frame.get_by_text('456',exact=True)).to_be_visible()
            submit('先用 ask_user 让我选择 30 或 36。得到答复后只把发运表里 PO-218 的 Units 改为选中的数量。')
            expect(l('.smart-question')).to_be_visible(timeout=120000)
            submit('36')
            expect(l('.diff-add')).to_contain_text('36',timeout=120000)
            assert path.read_bytes()==before
            submit('把同一行的 Warehouse 改为 East，数量仍是 36，不改其他内容。')
            expect(l('.diff-add')).to_have_count(2,timeout=120000)
            expect(l('.smart-review')).to_contain_text('East')
            assert path.read_bytes()==before
            p.screenshot(path=str(out/'word-live.png'))
            btn('应用并保存').click()
            expect(frame.get_by_text('East',exact=True)).to_be_visible(timeout=12000)
            after=Document(path)
            for i,(old,row) in enumerate(zip(d.tables[0].rows,after.tables[0].rows,strict=True)):
                assert [c.text for c in row.cells]==(['PO-0218','East','36'] if i==19 else [c.text for c in old.cells])
            assert after.paragraphs[1].text=='Order 456'
            print('SE51 live model → Word questions → review twice → save → independent verification OK')
            l('.file-viewer .ant-modal-close').click()
            expect(l('.file-viewer')).to_have_count(0)
            path,before=live_preview('orders.xlsx')
            expect(l('[data-address=B2]')).to_have_text('12')
            submit('订单表中编码 P-098 的数量改为 22，同一行 F 列添加公式数量乘单价，备份表 B2 改成文本 00012，保留前导零。不要改其他内容。')
            expect(l('.diff-add')).to_have_count(3,timeout=120000)
            assert path.read_bytes()==before
            p.screenshot(path=str(out/'sheet-live.png'))
            btn('应用并保存').click()
            expect(l('.smart-review')).to_have_count(0,timeout=12000)
            expect(l('[data-address=B2]')).to_have_text('12')
            saved=load_workbook(path)
            assert saved['订单']['B99'].value==22 and saved['订单']['F99'].value=='=B99*C99'
            assert saved['备份']['B2'].value=='00012' and saved['备份']['B2'].data_type=='s'
            assert saved['订单']['B2'].value==12 and saved['订单']['B98'].value==108
            assert not errors, errors
            print('SE52 live model → Excel review → save → independent verification OK')
    browser.close()
