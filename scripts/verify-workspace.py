"""Run against a renderer-only Vite build. No real Electron user data or network calls."""
import base64
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import traceback
import time
import zipfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

base = Path(__file__).resolve().parent
root = base.parent / '.smoke-compiled'
ui = root / 'ui' / 'index.html'
results = []
errors = []
cases = []


def case(name):
    def register(fn):
        cases.append((name, fn))
        return fn
    return register


def workbook():
    from openpyxl import Workbook
    wb = Workbook()
    sheet = wb.active
    sheet.title = '本月明细'
    sheet.append(['凭证号','业务类型','上月金额','本月金额','变动额'])
    for idx in range(1, 57):
        sheet.append([str(idx).zfill(6), ['办公用品','设备维护','差旅交通'][idx % 3], 1200 + idx, 1350.25 + idx, 150.25])
        for cell in sheet[idx+1][2:]:
            cell.number_format = '#,##0.00'
    sheet['E2'] = '=D2-C2'
    sheet['E3'] = '=D3-C3'
    sheet.row_dimensions[8].hidden = True
    summary = wb.create_sheet('摘要')
    summary['AA7'] = '跨列编号'
    wb.create_sheet('隐藏草稿').sheet_state = 'hidden'
    source, result = io.BytesIO(), io.BytesIO()
    wb.save(source)
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(result, 'w') as dest:
        for name in src.namelist():
            data = src.read(name)
            if name == 'xl/worksheets/sheet1.xml':
                data = data.replace(b'<f>D2-C2</f><v></v>', b'<f>D2-C2</f><v>150.25</v>')
            dest.writestr(name, data)
    return result.getvalue()


def select_excerpt(node, last=False):
    expect(node).to_be_visible()
    node.scroll_into_view_if_needed()
    box = node.evaluate("""(n,last)=>{
      const range = document.createRange()
      range.selectNodeContents(last ? n.lastChild : n)
      const {left,right,top,height} = range.getBoundingClientRect()
      return [left+1,right-1,top+height/2]
    }""",last)
    p.mouse.move(box[0],box[2])
    p.mouse.down()
    p.mouse.move(box[1],box[2],steps=8)
    p.mouse.up()
    expect(button('引用选段')).to_be_enabled()


def docx():
    out = io.BytesIO()
    paras = [
        '项目协作协议（示例合同）',
        '第一条　项目范围',
        '双方按照经确认的工作计划开展项目。交付范围以当期清单为准，清单应列明各项材料的名称、版本、负责人和计划完成时间。项目范围发生变化时，双方项目负责人共同核对变更项，保留修改前的清单及对应记录。',
        '第二条　资料交接',
        '双方应在交接清单中注明材料版本及签收日期。交接资料包括工作成果、使用说明、验收记录以及本期变更清单。补充交付的材料应注明所对应的阶段，以便核对。',
        '第三条　付款与验收',
        '甲方应于收到验收单后十个工作日内完成付款。',
    ]
    rows = [['阶段','交付材料','金额','核对依据'], ['第一阶段','方案及进度计划','12,000.00','双方确认的工作计划'],
            ['第二阶段','成果文件与验收记录','28,000.00','交付清单及验收单']]
    def para(t):
        return '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>'
    table = ''.join('<w:tr>' + ''.join('<w:tc>' + para(c) + '</w:tc>' for c in row) + '</w:tr>' for row in rows)
    with zipfile.ZipFile(out, 'w') as z:
        z.writestr('word/document.xml', '<w:document xmlns:w="urn:test"><w:body>' +
                   ''.join(map(para, paras)) + '<w:tbl>' + table + '</w:tbl></w:body></w:document>')
    return out.getvalue()


def pdf():
    parts = [b'<</Type/Catalog/Pages 2 0 R>>', b'<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>',
             b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 220 150]>>',
             b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 180 90]>>']
    raw, refs = b'%PDF-1.4\n', b'0000000000 65535 f \n'
    for i, part in enumerate(parts, 1):
        refs += b'%010d 00000 n \n' % len(raw)
        raw += b'%d 0 obj\n' % i + part + b'\nendobj\n'
    return raw + b'xref\n0 5\n' + refs + b'trailer\n<</Root 1 0 R/Size 5>>\nstartxref\n%d\n%%%%EOF' % len(raw)


def shot(name):
    p.wait_for_timeout(350)
    p.screenshot(path=root / (name + '.png'))


def select_chat(index):
    l('.conversation-open').nth(index).click()
    p.wait_for_timeout(130)


def button(name):
    return p.get_by_role('button', name=name, exact=True).or_(l('button').filter(has_text=name)).first if name not in ['发送','放大','关闭'] else p.get_by_role('button',name=name,exact=True).first


def text(value):
    return p.get_by_text(value, exact=True).first


def panel(name):
    l('.panel-actions').get_by_text(name, exact=True).click()


def draft():
    return l('.compose-box textarea').first


def calls(key):
    return p.evaluate('(k)=>calls.filter(c=>c[k]).map(c=>c[k])', key)


def open_model():
    l('.model-switch').click()
    l('.profile-bar').wait_for()
    p.wait_for_timeout(380)


def switch_model(name):
    l('.profile-line .ant-select').click()
    l('.ant-select-item-option-content').filter(has_text=name).first.click()
    p.wait_for_timeout(180)


@case('W01')
def layout():
    for w, h in [(900,600),(1280,800),(1920,1080)]:
        p.set_viewport_size(dict(width=w,height=h))
        assert p.evaluate('document.documentElement.scrollWidth<=innerWidth')
        send = button('发送').bounding_box()
        assert send['y'] + send['height'] <= h
        if w == 1280:
            shot('welcome')
        panel('任务')
        expect(l('.workspace-sidebar')).to_be_hidden() if w == 900 else expect(l('.workspace-sidebar')).to_be_visible()
        panel('任务')

    # 同名会话、执行中的会话、未归类会话在同一个列表里。
    p.evaluate("""localStorage.setItem('delepi.workspace.projects.v1', JSON.stringify([
      {id:'a',name:'年度报表',path:'/work/report',ids:['c1','c2']},
      {id:'b',name:'合作协议'+ '修订稿'.repeat(10),path:'',ids:['c3']}
    ]))""")
    p.reload()
    p.set_viewport_size(dict(width=1280,height=800))
    rows=l('.conversation-open')
    expect(rows.nth(1)).to_have_attribute('title','项目周报格式调整 · 年度报表')
    expect(rows.nth(2).locator('.state-dot.active')).to_be_visible()
    expect(rows.nth(3)).to_contain_text('合作协议')
    expect(rows.first.locator('.conversation-project')).to_have_count(0)
    assert rows.nth(3).evaluate('n=>n.scrollWidth<=n.clientWidth')
    assert rows.nth(3).locator('.conversation-project').evaluate('n=>n.scrollWidth>n.clientWidth')
    shot('conversation-projects')
    p.get_by_role('combobox',name='切换项目').click()
    l('.ant-select-item-option-content').filter(has_text='年度报表').click()
    p.get_by_role('tab',name='历史对话').click()
    expect(rows).to_have_count(2)
    expect(l('.conversation-project')).to_have_count(0)


@case('W02')
def editor():
    expect(button('发送')).to_be_disabled()
    draft().fill('保留我的草稿')
    expect(l('.example-list button')).to_have_text(['提炼要点','整理会议纪要','拟定工作计划'])
    text('数据分析').click()
    expect(text('分析变化')).to_be_visible()
    text('编程开发').click()
    expect(text('定位构建报错')).to_be_visible()
    text('文档处理').click()
    text('比对文档版本').click()
    assert draft().input_value().startswith('保留我的草稿\n')
    draft().dispatch_event('keydown', {'key':'Enter','isComposing':True})
    draft().press('Shift+Enter')
    assert not calls('send')
    button('插入路径').click()
    button('选择文件夹').click()
    expect(p.get_by_placeholder('文件或文件夹的完整路径')).to_have_value('/home/test/project')
    p.get_by_placeholder('文件或文件夹的完整路径').fill('/home/test/my project/合同.docx')
    button('插入草稿').click()
    assert 'my project/合同.docx' in draft().input_value()
    draft().press('Enter')
    p.wait_for_timeout(240)
    assert len(calls('send')) == 1, calls('send')


@case('W03')
def shortcut():
    p.keyboard.press('Control+b')
    expect(l('.workspace-sidebar')).to_be_hidden()
    p.keyboard.press('Control+k')
    expect(l('.conversation-tags')).to_have_count(0)
    p.get_by_placeholder('搜索对话、项目或操作').fill('周报格式')
    p.keyboard.press('Enter')
    p.wait_for_timeout(240)
    assert calls('load')[-1] == 'c1'
    p.keyboard.press('Control+b')
    expect(l('.workspace-sidebar')).to_be_visible()


def resize_pane(name,selector,by):
    divider=p.get_by_role('separator',name=name)
    divider.wait_for(state='attached')
    expect(divider).to_have_attribute('aria-valuenow',re.compile(r'^[1-9]\d+$'))
    original=l(selector).bounding_box()['width']
    edge=divider.bounding_box()['x']
    p.mouse.move(edge,260)
    p.mouse.down()
    p.mouse.move(edge+by,260,steps=6)
    p.mouse.up()
    changed=l(selector).bounding_box()['width']
    assert abs(changed-original)>20,(original,changed)
    p.mouse.dblclick(divider.bounding_box()['x'],260)
    assert abs(l(selector).bounding_box()['width']-original)<2


@case('W04')
def project():
    button('新建项目').click()
    p.get_by_placeholder('例如，季度报告').fill('报表开发')
    expect(l('.ant-modal-footer .ant-btn-primary')).to_be_disabled()
    p.get_by_placeholder('粘贴本机文件夹路径').fill('reports')
    expect(l('.ant-modal-footer .ant-btn-primary')).to_be_disabled()
    p.get_by_placeholder('粘贴本机文件夹路径').fill('/home/dev/reports')
    l('.ant-modal-footer .ant-btn-primary').click()
    button('新建对话').click()
    expect(l('.workspace-title')).to_contain_text('报表开发')
    assert not draft().input_value()
    button('引用项目目录').click()
    expect(draft()).to_have_value('/home/dev/reports')
    expect(l('.insert-project')).to_have_count(0)
    expect(p.get_by_role('tab',name='项目文件')).to_have_attribute('aria-selected','true')
    expect(l('.remote-address')).to_have_text('本机目录')
    assert calls('localFolder') == ['/home/dev/reports']
    resize_pane('对话导航宽度','.workspace-sidebar',40)
    expect(l('.workspace-sidebar .remote-list')).to_be_visible()
    text('预算.json').click()
    expect(l('.editor-heading')).to_contain_text('JSON')
    expect(l('.editor-bar')).to_contain_text('/home/dev/reports/预算.json')
    expect(l('.editor-save')).to_be_disabled()
    l('.cm-content').press('End')
    p.keyboard.insert_text(' ')
    l('.editor-save').click()
    expect(l('.editor-save')).to_be_disabled()
    assert calls('savedText')[-1]['file']=={'kind':'local','path':'/home/dev/reports/预算.json'}
    button('关闭编辑器').click()
    text('季度报告.docx').click()
    button('编辑原文件').click()
    assert calls('open')[-1]=='/home/dev/reports/季度报告.docx'
    p.keyboard.press('Escape')
    expect(l('.file-viewer')).to_have_count(0)
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.conversation-open')).to_have_count(1)
    assert not calls('send')
    assert p.evaluate("JSON.parse(localStorage.getItem('delepi.workspace.projects.v1'))[0].ids[0]") == 'z1'
    draft().fill('')
    button('项目管理').click()
    text('编辑项目').click()
    expect(p.get_by_placeholder('粘贴本机文件夹路径')).to_have_value('/home/dev/reports')
    p.get_by_placeholder('例如，季度报告').fill('报表开发 · Linux')
    ssh = p.get_by_role('switch',name='SSH 连接')
    expect(ssh).not_to_be_checked()
    ssh.click()
    expect(button('测试连接')).to_be_disabled()
    expect(l('.ant-modal-footer .ant-btn-primary')).to_be_disabled()
    host = p.get_by_placeholder('主机名或 IP 地址')
    host.fill('user@build.example')
    p.get_by_placeholder('远程用户名').fill('dev')
    expect(button('测试连接')).to_be_disabled()
    host.fill('build.example')
    remote_dir = p.get_by_placeholder('留空使用 ~/')
    remote_dir.fill('C:/local')
    expect(button('测试连接')).to_be_disabled()
    expect(l('.ant-modal-footer .ant-btn-primary')).to_be_disabled()
    remote_dir.fill('/srv/work tree')
    assert not calls('ssh')
    p.evaluate("window.pauseSsh=true")
    button('测试连接').click()
    p.wait_for_function("!!window.finishSsh")
    host.fill('linux.example')
    p.evaluate("window.pauseSsh=false; window.finishSsh('connected')")
    expect(l('.project-ssh-test')).not_to_contain_text('验证通过')
    p.evaluate("window.sshResult='unknown'")
    button('测试连接').click()
    expect(l('.project-ssh-test')).to_contain_text('known_hosts')
    p.evaluate("window.sshResult='directory'")
    button('测试连接').click()
    expect(l('.project-ssh-test')).to_contain_text('检查远端目录')
    remote_dir.fill('/srv/other')
    expect(l('.project-ssh-test')).not_to_contain_text('检查远端目录')
    remote_dir.fill('/srv/work tree')
    p.evaluate("window.sshResult='connected'")
    button('测试连接').click()
    expect(l('.project-ssh-test')).to_contain_text('登录验证通过')
    p.set_viewport_size({'width':1024,'height':720})
    expect(l('.ant-modal-footer .ant-btn-primary')).to_be_in_viewport(ratio=1)
    p.set_viewport_size({'width':1366,'height':820})
    assert calls('ssh')[-1] == {'host':'linux.example','port':22,'username':'dev','directory':'/srv/work tree'}
    shot('project-ssh')
    l('.ant-modal-footer .ant-btn-primary').click()
    expect(draft()).to_have_value('')
    draft().fill('检查工作目录')
    expect(button('执行环境')).to_contain_text('选择环境')
    assert not calls('directory')
    expect(button('发送')).to_be_disabled()
    draft().press('Enter')
    assert not calls('send')
    button('执行环境').click()
    text('远端模式 · dev@linux.example:22 /srv/work tree').click()
    expect(draft()).to_have_value('检查工作目录')
    expect(button('插入路径')).to_be_enabled()
    expect(button('引用项目目录')).to_be_enabled()
    expect(button('添加文件')).to_have_attribute('title','附件保存在本机，不自动上传到远端')
    expect(button('发送')).to_be_enabled()
    expect(button('执行环境')).to_contain_text('dev@linux.example')
    expect(button('执行环境')).to_have_attribute('title','远端模式 · dev@linux.example:22 /srv/work tree')
    expect(button('引用项目目录')).to_have_attribute('title','插入远端目录 /srv/work tree')
    expect(button('远端目录')).to_have_attribute('aria-pressed','true')
    expect(l('.remote-address')).to_have_text('dev@linux.example')
    assert len(calls('directory')) == 1 and not calls('directory')[0]['relative']
    expect(draft()).to_be_focused()
    for width in (900, 1366):
        p.set_viewport_size({'width':width,'height':820})
        expect(button('执行环境')).to_be_in_viewport(ratio=1)
        expect(button('发送')).to_be_in_viewport(ratio=1)
        assert l('.compose-bar').evaluate("el=>el.scrollWidth<=el.clientWidth")
    button('插入路径').click()
    expect(p.get_by_placeholder('文件或文件夹的完整路径')).to_have_value('/home/dev/reports')
    p.get_by_role('dialog',name='插入本地路径').locator('.ant-modal-footer .ant-btn-default').click()
    expect(p.get_by_placeholder('文件或文件夹的完整路径')).to_have_count(0)
    expect(draft()).to_have_value('检查工作目录')
    button('引用项目目录').click()
    expect(draft()).to_have_value('检查工作目录\n/srv/work tree')
    draft().fill('检查工作目录')
    text('src').click()
    text('components').click()
    text('docs').click()
    expect(text('Editor.tsx')).to_be_visible()
    assert [x['relative'] for x in calls('directory')] == ['', 'src','src/components','docs']
    expect(l('.remote-list')).to_be_in_viewport(ratio=1)
    assert l('.remote-list').evaluate("n=>n.scrollHeight>n.clientHeight && n.getBoundingClientRect().bottom<=document.querySelector('.sidebar-footer').getBoundingClientRect().top+1")
    p.mouse.move(3,3)
    shot('remote-tree')
    p.set_viewport_size({'width':900,'height':700})
    expect(button('发送')).to_be_in_viewport(ratio=1)
    assert l('.remote-list').evaluate("e=>e.scrollWidth<=e.clientWidth")
    assert l('.remote-list').evaluate("e=>e.getBoundingClientRect().bottom<=document.querySelector('.sidebar-footer').getBoundingClientRect().top+1")
    text('Editor.tsx').click()
    expect(l('.editor-heading')).to_contain_text('React · TSX')
    expect(l('.editor-bar')).to_contain_text('dev@linux.example:22')
    expect(l('.cm-line span').first).to_be_visible()
    expect(l('.editor-save')).to_be_disabled()
    expect(button('与对话并排')).to_have_count(0)
    code=l('.cm-content')
    code.press('Control+End')
    p.keyboard.insert_text('// 补充说明')
    expect(l('.editor-heading')).to_contain_text('未保存')
    button('撤销').click()
    expect(l('.editor-save')).to_be_disabled()
    button('重做').click()
    expect(l('.editor-save')).to_be_enabled()
    p.evaluate("window.delaySave=true")
    code.press('Control+s')
    p.wait_for_function('!!window.completeSave')
    p.keyboard.insert_text('继续修改')
    p.evaluate("window.delaySave=false;window.completeSave()")
    expect(l('.editor-save')).to_be_enabled()
    assert calls('savedText')[-1]['file']['relative']=='src/components/Editor.tsx'
    assert calls('savedText')[-1]['draft']['text'].endswith('补充说明')
    code.press('Control+s')
    expect(l('.editor-save')).to_be_disabled()
    # 重新载入期间旧编辑器仍显示同一段文字，等新实例接管键盘后再输入。
    before_reload=code.element_handle()
    button('重新载入').click()
    p.wait_for_function('node=>!node.isConnected',arg=before_reload)
    expect(button('重新载入')).to_be_enabled()
    expect(code).to_contain_text('继续修改')
    code.press('Control+End')
    p.keyboard.insert_text('保留这段')
    expect(code).to_contain_text('保留这段')
    p.evaluate("window.conflict=true")
    button('保存到远端').click()
    expect(l('.editor-error')).to_contain_text('未覆盖')
    expect(code).to_contain_text('保留这段')
    button('关闭编辑器').click()
    button('继续编辑').click()
    expect(code).to_contain_text('保留这段')
    button('重新载入').click()
    l('.ant-modal-confirm .ant-btn-dangerous').click()
    expect(code).not_to_contain_text('保留这段')
    p.evaluate("window.conflict=false")
    p.set_viewport_size({'width':1366,'height':820})
    p.mouse.move(4,4)
    shot('remote-editor')
    button('关闭编辑器').click()
    expect(draft()).to_have_value('检查工作目录')
    for filename in ['使用说明.docx','项目计划.xlsx']:
        text(filename).click()
        expect(l('.file-preview')).to_contain_text('本月明细' if 'xlsx' in filename else '项目协作协议')
        button('编辑本机副本').click()
        expect(button('打开本机副本')).to_be_visible()
        assert calls('open')[-1]=='/home/test/'+filename
        button('保存到远端').click()
        p.wait_for_function("window.calls.filter(c=>c.saveCopy).length===window.calls.filter(c=>c.officeCopy).length")
        p.keyboard.press('Escape')
        expect(l('.file-viewer')).to_have_count(0)
    text('示例').click()
    formats={'sql':'SQL','js':'JavaScript','cjs':'JavaScript','mjs':'JavaScript','ts':'TypeScript',
             'md':'Markdown','cpp':'C++','cs':'C#','java':'Java','py':'Python','go':'Go','vue':'Vue',
             'jsx':'React · JSX','tsx':'React · TSX','json':'JSON','xml':'XML','html':'HTML','txt':'纯文本'}
    for ext,label in formats.items():
        text('sample.'+ext).click()
        expect(l('.editor-language')).to_have_text(label)
        if ext!='txt':
            expect(l('.cm-line span').first).to_be_visible()
        button('关闭编辑器').click()
    p.evaluate("window.readOnly=true")
    text('sample.txt').click()
    expect(l('.editor-heading')).to_contain_text('只读文件')
    expect(l('.cm-content')).to_have_attribute('contenteditable','false')
    expect(button('保存到远端')).to_have_count(0)
    button('关闭编辑器').click()
    p.evaluate('window.readOnly=false')
    text('示例').click()
    text('Editor.tsx').hover()
    button('引用文件 Editor.tsx').click()
    expect(draft()).to_have_value('检查工作目录\n/srv/work tree/src/components/Editor.tsx')
    expect(draft()).to_be_focused()
    p.set_viewport_size({'width':1366,'height':820})
    text('Editor.tsx').hover()
    button('复制路径 Editor.tsx').click()
    assert p.evaluate('navigator.clipboard.readText()') == '/srv/work tree/src/components/Editor.tsx'
    text('components').click()
    expect(text('Editor.tsx')).to_have_count(0)
    text('components').click()
    expect(text('Editor.tsx')).to_be_visible()
    assert [x['relative'] for x in calls('directory')]==['','src','src/components','docs','示例']
    text('assets').click()
    expect(l('.remote-state[role=alert]')).to_contain_text('无法读取目录')
    p.evaluate('window.allowAssets=true')
    button('重试').click()
    expect(text('空目录')).to_be_visible()
    text('tests').click()
    expect(text('case-80.ts')).to_be_visible()
    expect(text('case-81.ts')).to_have_count(0)
    l('.remote-list').get_by_text('显示更多',exact=False).click()
    expect(text('case-92.ts')).to_be_visible()
    button('刷新目录').click()
    p.wait_for_function("window.calls.filter(c=>c.directory?.relative==='src/components').length===2")
    expect(text('Editor.tsx')).to_be_visible()
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.remote-panel')).to_have_count(0)
    expect(l('.conversation-open')).to_have_count(1)
    p.evaluate('window.holdDirectory=true')
    button('远端目录').click()
    p.wait_for_function('!!window.finishDirectory')
    button('执行环境').click()
    text('本地模式').click()
    p.evaluate("window.holdDirectory=false; window.finishDirectory({directory:'/old',entries:[{type:'file',name:'stale'}]})")
    expect(l('.remote-address')).to_have_text('本机目录')
    expect(button('远端目录')).to_have_count(0)
    button('切换浏览目录').click()
    l('.ant-dropdown-menu-item').filter(has_text='远端目录').first.click()
    text('src').click()
    text('components').click()
    expect(button('引用文件 Editor.tsx')).to_have_count(0)
    text('Editor.tsx').click()
    expect(l('.cm-content')).to_contain_text('继续修改')
    l('.cm-content').press('Control+End')
    p.keyboard.insert_text('分栏测试')
    expect(button('放大编辑区')).to_be_visible()
    expect(draft()).to_be_in_viewport()
    transfer_files('paste',['并排.txt'])
    expect(l('.pending-preview')).to_have_text('并排.txt')
    button('移除 并排.txt').click()
    expect(l('.cm-content')).to_contain_text('分栏测试')
    resize_pane('编辑区宽度','.text-editor',-55)
    divider=p.get_by_role('separator',name='编辑区宽度')
    start=l('.text-editor').bounding_box()['width']
    divider.press('ArrowLeft')
    assert l('.text-editor').bounding_box()['width']>start
    p.set_viewport_size({'width':900,'height':700})
    expect(button('放大编辑区')).to_have_count(0)
    expect(l('.cm-content')).to_contain_text('分栏测试')
    p.set_viewport_size({'width':1366,'height':820})
    expect(button('放大编辑区')).to_be_visible()
    l('.cm-content').press('Control+z')
    expect(l('.cm-content')).not_to_contain_text('分栏测试')
    expect(l('.editor-save')).to_be_disabled()
    expect(l('.ant-message-notice')).to_have_count(0)
    shot('split-editor')
    button('放大编辑区').click()
    expect(l('.cm-content')).to_contain_text('继续修改')
    button('关闭编辑器').click()
    expect(button('远端目录')).to_have_count(0)
    expect(l('.workspace-sidebar')).to_be_visible()
    button('执行环境').click()
    text('远端模式 · dev@linux.example:22 /srv/work tree').click()
    expect(text('src')).to_be_visible()
    expect(text('stale')).to_have_count(0)
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.remote-panel')).to_have_count(0)
    draft().fill('检查工作目录')
    assert not calls('send') and len(calls('ssh')) == 4
    p.mouse.move(5,5)
    shot('project-target')
    draft().press('Enter')
    p.wait_for_function("window.calls.some(c=>c.send)")
    sent=calls('send')[-1]
    assert sent['message']=='检查工作目录'
    transfer_files('drop',['操作中.txt'])
    transfer_files('paste',['操作中.txt'])
    expect(l('.pending-files')).to_have_count(0)
    assert sent['executionTarget'] == {'kind':'ssh','projectId':p.evaluate("JSON.parse(localStorage.getItem('delepi.workspace.projects.v1'))[0].id"),
       'ssh':{'host':'linux.example','username':'dev','port':22,'directory':'/srv/work tree'}}
    button('项目管理').click()
    text('编辑项目').click()
    expect(host).to_have_value('linux.example')
    ssh.click()
    l('.ant-modal-footer .ant-btn-primary').click()
    expect(button('执行环境')).to_be_disabled()
    expect(button('执行环境')).to_contain_text('linux.example')
    p.evaluate("window.finishRun('z1')")
    expect(button('执行环境')).to_contain_text('重选环境')
    draft().fill('切回本机')
    expect(button('发送')).to_be_disabled()
    button('执行环境').click()
    text('本地模式').click()
    expect(button('引用项目目录')).to_be_visible()
    button('发送').click()
    p.wait_for_function("window.calls.filter(c=>c.send).length===2")
    assert calls('send')[-1]['executionTarget']=={'kind':'local','projectDirectory':'/home/dev/reports'}
    p.get_by_role('tab',name='项目文件').click()
    expect(l('.remote-root')).to_contain_text('/home/dev/reports')
    expect(l('.remote-panel')).to_have_count(1)
    p.evaluate("window.finishRun('z1')")
    assert not p.evaluate("JSON.parse(localStorage.getItem('delepi.workspace.projects.v1'))[0].ssh")
    button('项目管理').click()
    text('删除项目').click()
    l('.ant-modal-confirm .ant-btn-dangerous').click()
    expect(l('.conversation-open')).to_have_count(9)
    assert not calls('deleted')


@case('W05')
def draft_switch():
    select_chat(0)
    draft().fill('对话 A')
    select_chat(1)
    expect(draft()).to_have_value('')
    draft().fill('对话 B')
    select_chat(0)
    expect(draft()).to_have_value('对话 A')
    l('.row-menu').nth(0).click()
    text('删除对话').click()
    l('.ant-modal-confirm .ant-btn-default').first.click()
    assert not calls('deleted')


@case('W06')
def project_binding():
    p.evaluate("""localStorage.setItem('delepi.workspace.projects.v1', JSON.stringify([
        {id:'a', name:'本月报表', path:'/work/reports', ids:['c1','c2']},
        {id:'b', name:'核对清单', path:'/work/list', ids:[]}
    ]))""")
    p.reload()
    select_chat(0)
    expect(l('.panel-actions')).not_to_contain_text('文件')
    p.keyboard.press('Control+k')
    expect(l('.quick-list')).not_to_contain_text('会话文件')
    p.keyboard.press('Escape')
    def move_to(name):
        l('.conversation-row[data-active=true] .row-menu').click()
        text('归入项目').hover()
        l('.ant-dropdown-menu-item:visible').get_by_text(name,exact=True).click()
    def send_to(target, label, chat='c0'):
        draft().fill(label)
        button('发送').click()
        p.wait_for_function('label=>calls.some(c=>c.send?.message===label)',arg=label)
        assert calls('send')[-1]['executionTarget']==target
        assert calls('send')[-1]['conversationId']==chat
        p.evaluate("id=>window.finishRun(id)",chat)
    move_to('本月报表')
    send_to({'kind':'local','projectDirectory':'/work/reports'},'第一次归入')
    move_to('核对清单')
    send_to({'kind':'local','projectDirectory':'/work/list'},'转入另一个项目')
    move_to('移出项目')
    send_to({'kind':'local'},'移出')
    p.get_by_role('combobox',name='切换项目').click()
    l('.ant-select-item-option-content').filter(has_text='本月报表').click()
    expect(l('.remote-root')).to_contain_text('/work/reports')
    expect(l('.history-heading')).not_to_be_visible()
    expect(l('.workspace-title')).to_have_attribute('title','本月报表 / 项目周报格式调整')
    send_to({'kind':'local','projectDirectory':'/work/reports'},'切换到本月报表','c1')
    shot('project-tree')
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.conversation-open')).to_have_count(2)
    l('.history-heading button[aria-pressed]').click()
    expect(l('.conversation-open')).to_have_count(1)
    expect(l('.conversation-open')).to_contain_text('检查数据导入逻辑')
    shot('project-history')
    return '会话归入、改归、移出、切换项目同步切换对话、执行中筛选、会话文件入口移除'


@case('W07')
def long_chat():
    t = time.monotonic()
    select_chat(6)
    text('历史消息-9999-正文').wait_for()
    elapsed = round(1000*(time.monotonic()-t))
    mounted = l('.chat-user-bubble').count()
    assert 1 <= mounted <= 48, mounted
    text('较早消息').click()
    text('历史消息-9904-正文').wait_for()
    p.keyboard.press('Control+f')
    p.get_by_placeholder('查找消息或附件名').fill('消息-0-正文')
    p.keyboard.press('Enter')
    text('历史消息-0-正文').wait_for()
    p.get_by_placeholder('查找消息或附件名').press('Escape')
    text('回到最新').click()
    text('历史消息-9999-正文').wait_for()
    return f'10000 条历史，首屏挂载 {mounted} 条，点击至可见约 {elapsed} ms，包含 130 ms 等待'


@case('W08')
def reading():
    select_chat(6)
    box = l('.timeline-scroll')
    p.wait_for_timeout(750)
    box.hover()
    p.mouse.wheel(0, -900)
    p.wait_for_timeout(300)
    pos = box.evaluate('n=>n.scrollTop')
    draft().fill('未发送')
    p.evaluate("testSignal('other'); streamUpdate()")
    p.wait_for_timeout(360)
    assert abs(box.evaluate('n=>n.scrollTop') - pos) <= 2
    expect(button('滚动到底部')).to_be_visible()
    button('滚动到底部').click()
    expect(l('.timeline-scroll')).to_contain_text('进度29')
    p.evaluate("""testData.c5=[{id:'long',role:'assistant',content:'正文内容',status:'success',
      createdAt:new Date().toISOString(),thinking:'根据资料核对合同条款及期限。'.repeat(170)+'X'.repeat(500)+'末尾'}]""")
    select_chat(5)
    summary=l('.ant-think-status-wrapper')
    expect(summary).to_be_visible()
    for width in (1366,900):
        p.set_viewport_size(dict(width=width,height=670))
        for expanded in (False,True):
            if expanded:
                summary.click()
                expect(l('.ant-think-content')).to_contain_text('末尾')
            p.wait_for_timeout(380)
            for selector in ('.timeline-scroll','.chat-message-list','.ant-think','.ant-think-status-wrapper'):
                assert l(selector).first.evaluate('n=>n.scrollWidth<=n.clientWidth+1'), (selector,width,expanded)
            assert summary.evaluate("n=>n.getBoundingClientRect().right<=n.closest('.timeline-scroll').getBoundingClientRect().right")
            if expanded:
                assert l('.ant-think-content').evaluate('n=>n.scrollWidth<=n.clientWidth+1')
                summary.click()
                p.wait_for_timeout(350)
    p.evaluate("streamThought('c5','核对合同条款范围。'.repeat(200)+'X'.repeat(600))")
    expect(l('.ant-think-status-wrapper').last).to_contain_text('思考中')
    expect(l('.ant-think-content').last).to_be_visible()
    for selector in ('.ant-bubble-list-scroll-box','.ant-think','.ant-think-content'):
        assert l(selector).last.evaluate('n=>n.scrollWidth<=n.clientWidth+1'),selector
    return '万条历史消息中阅读位置稳定，长思考在收起、展开和流式状态均无横向滚动'


@case('W09')
def outputs():
    select_chat(1)
    expect(l('.delegated-result')).to_have_count(4)
    expect(l('.delegated-result').nth(2)).to_contain_text('记录于')
    expect(l('.delegated-result').last).to_contain_text('无输出')
    panel('任务')
    rows = l('.task-row').filter(has_text='检查格式与标题层级')
    expect(rows).to_have_count(2)
    rows.first.get_by_text('查看输出').click()
    expect(l('.result-info')).to_contain_text('报告乙')
    expect(l('.result-info')).not_to_contain_text('报告甲')
    p.keyboard.press('Escape')
    p.wait_for_timeout(400)
    shot('outputs')
    return l('.delegated-result').first.inner_text()


@case('W10')
def concurrent():
    select_chat(2)
    p.evaluate("testSignal('A');testSignal('B')")
    panel('任务')
    expect(l('.task-row')).to_have_count(2)
    l('.task-row').filter(has_text='模块A').get_by_text('执行记录').click()
    field=p.get_by_placeholder('向此任务发送消息')
    field.fill('仅给 A')
    field.press('Enter')
    expect(field).to_have_value('')
    assert calls('note') == [dict(conversationId='c2',delegateCallId='A',message='仅给 A')]
    expect(button('发送任务消息')).to_be_disabled()
    panel('任务')
    l('.task-row').filter(has_text='模块B').get_by_text('执行记录').click()
    field.fill('不发送')
    panel('任务')
    l('.task-row').filter(has_text='模块B').get_by_text('执行记录').click()
    expect(field).to_have_value('不发送')
    shot('parallel')
    button('停止此任务').click()
    assert calls('stop') == [dict(conversationId='c2',delegateCallId='B')]
    assert not calls('abort')
    p.evaluate("testSignal('B','completed')")
    expect(p.get_by_placeholder('任务已结束')).to_be_disabled()


@case('W11')
def memory_tool():
    select_chat(4)
    expect(l('.memory-action')).to_have_count(3)
    def gaps():
        return l('.memory-action button').evaluate_all('a=>a.map(x=>x.getBoundingClientRect().top)')
    y = gaps()
    assert all(32 <= b-a <= 42 for a,b in zip(y,y[1:])), y
    expect(l('.memory-action').first).to_contain_text('1 条')
    assert '数据按月核对' not in l('body').inner_text()
    l('.memory-action button').first.click()
    text('数据按月核对').wait_for()
    assert gaps()[1] >= l('.result-info').first.evaluate("n=>n.getBoundingClientRect().bottom")
    shot('memory-spacing')
    l('.memory-action button').first.click()
    assert gaps()==y
    expect(l('.memory-action').last).to_contain_text('未命中 1 条')

@case('W12')
def memory():
    text('记忆管理').click()
    l('.memory-summary').first.wait_for()
    text('筛选').click()
    p.get_by_placeholder('记忆类型（精确匹配）').fill('财务核对规则')
    p.get_by_placeholder('记忆类型（精确匹配）').press('Enter')
    text('手动录入记忆').click()
    modal=l('.ant-modal:visible').last
    modal.locator('input[placeholder*="记忆类型"]').fill('审计复核')
    modal.locator('input[placeholder*="标题"]').fill('业务规则')
    modal.locator('textarea').nth(0).fill('核对金额')
    modal.get_by_placeholder('写明适用场景和环境，未注明环境时默认本机').fill('本机月度结账')
    text('提交记录').click()
    p.wait_for_timeout(450)
    assert 'environment' not in calls('memoryRecord')[-1]
    assert calls('memoryRecord')[-1]['memories'][0]['type']=='审计复核'
    l('.ant-modal-confirm .ant-btn-primary').first.click()
    p.wait_for_timeout(350)
    p.get_by_placeholder('记忆类型（精确匹配）').fill('审计复核')
    p.get_by_placeholder('记忆类型（精确匹配）').press('Enter')
    expect(l('.memory-summary').first).to_contain_text('审计复核')
    expect(l('.memory-summary').first).to_contain_text('本机月度结账')
    shot('memory')


@case('W13')
def team():
    text('人员与技能').click()
    p.get_by_placeholder('搜索人员、职责或技能').fill('核对金额')
    expect(l('.member-summary')).to_have_count(1)
    shot('team')
    text('以此新建').click()
    expect(p.get_by_placeholder('如：小周')).to_have_value('')
    expect(p.get_by_placeholder('该成员的职责描述')).to_have_value('校对文档')
    p.keyboard.press('Escape')
    p.wait_for_timeout(410)
    p.get_by_role('switch',name='启用 小林').click()
    p.wait_for_timeout(140)
    assert calls('member')[-1]['enabled'] is False
    assert calls('member')[-1]['skillTags']==['核对金额']


@case('W14')
def profile():
    select_chat(0)
    open_model()
    shot('profile')
    p.set_viewport_size({'width':900,'height':600})
    assert p.evaluate("document.documentElement.scrollWidth<=900")
    field = l('#mainModelName')
    expect(field).to_have_value('model0')
    field.fill('new-name')
    switch_model('日常办公')
    expect(field).to_have_value('model1')
    assert calls('save')[-1]['profileId']=='1'
    assert calls('switch')[-1] == {'conversationId':'c0','id':'2'}
    switch_model('通用方案')
    expect(field).to_have_value('new-name')
    text('执行智能体').click()
    expect(l('#executorModelName')).to_have_value('worker0')
    for slot, keys in [('执行智能体', ['executorModelBaseUrl', 'executorModelApiKey', 'executorModelName']),
                       ('视觉识别', ['visionLlmBaseUrl', 'visionLlmApiKey', 'visionLlmModel'])]:
        if slot == '视觉识别':
            text(slot).click()
            hint=text('请填写下方的视觉模型配置')
            expect(hint).to_be_visible()
            l('#visionEnabled').click()
            expect(hint).not_to_be_visible()
            expect(l('#visionLlmModel')).to_be_disabled()
            l('#visionEnabled').click()
            expect(hint).to_be_visible()
            expect(l('.ant-message-notice-info')).to_have_count(0)
        for key, value in zip(keys, ['https://example.invalid', 'demo', 'new-name']):
            field = l('#' + key)
            field.fill(value)
            field.press('Tab')
            p.wait_for_function('k=>calls.some(c=>c.save?.key===k && c.save.profileId==="1")',arg=key)
    switch_model('日常办公')
    expect(l('#visionLlmModel')).to_have_value('')
    switch_model('通用方案')
    for slot, model in [('视觉识别','visionLlmModel'), ('执行智能体','executorModelName'), ('主智能体','mainModelName')]:
        text(slot).click()
        expect(l('#' + model)).to_have_value('new-name')


@case('W15')
def fail_profile():
    select_chat(0)
    open_model()
    p.evaluate('window.failSwitch=true;window.failSave=true')
    switch_model('日常办公')
    expect(l('#mainModelName')).to_have_value('model0')
    l('#mainModelName').fill('lost')
    l('#mainModelName').press('Tab')
    expect(l('#mainModelName')).to_have_value('model0')
    expect(l('.ant-message')).to_contain_text('保存失败')


@case('W16')
def no_binding():
    select_chat(7)
    text('历史内容仍在').wait_for()
    open_model()
    expect(l('.model-fields')).to_be_hidden()
    assert not calls('save') and not calls('switch')
    p.keyboard.press('Escape')
    expect(l('.ant-drawer-content')).to_be_hidden()
    text('历史内容仍在').wait_for()
    draft().fill('核对资料')
    draft().press('Enter')
    expect(l('.ant-modal')).to_have_count(1)
    expect(l('.ant-modal-body')).to_contain_text('方案')
    expect(l('.ant-message-notice')).to_have_count(0)
    expect(draft()).to_have_value('核对资料')
    text('前往配置 →').click()
    expect(l('.profile-bar')).to_be_visible()
    assert not calls('send')
    p.reload()
    select_chat(5)
    p.evaluate("""() => {
        electronAPI.config.getConversationReadiness=async()=>({
          profileResolved:true,profilesAvailable:2,missing:['baseUrl','apiKey','modelName']
        })
    }""")
    draft().fill('再发一次')
    draft().press('Enter')
    expect(l('.ant-modal-body')).to_contain_text('请填写接口地址、API 密钥、模型名称')
    expect(l('.ant-message-notice')).to_have_count(0)
    assert not calls('send')


@case('W17')
def new_profile():
    open_model()
    text('新建方案').click()
    field=p.get_by_placeholder('方案名称',exact=False)
    field.fill('通用方案')
    expect(button('创建并切换')).to_be_disabled()
    field.fill('新测试方案')
    button('创建并切换').click()
    expect(l('.profile-line')).to_contain_text('新测试方案')
    expect(l('#mainModelName')).to_have_value('')
    button('管理方案').click()
    text('删除当前方案').click()
    l('.ant-modal-confirm .ant-btn-dangerous').click()
    expect(l('.model-fields')).to_be_hidden()


@case('W18')
def word():
    p.evaluate("""()=>{const f=structuredClone(testData.c3[0].attachments[0]);
        f.id='other-doc';f.storageKey='archive/原稿.docx';testData.c3[0].attachments.push(f)}""")
    select_chat(3)
    draft().fill('请复核这段文字')
    text('原稿.docx').click()
    expect(l('.file-preview article')).to_contain_text('示例合同')
    expect(l('.file-preview td').nth(2)).to_have_text('金额')
    expect(l('.file-preview td').nth(10)).to_have_text('28,000.00')
    widths = []
    for w,h in [(900,600),(1920,1080),(1366,820)]:
        p.set_viewport_size(dict(width=w,height=h))
        expect(l('.file-preview article p').first).to_be_visible()
        l('.file-preview article').scroll_into_view_if_needed()
        width = round(l('.file-preview article p').first.bounding_box()['width'])
        assert width >= min(1100,w-170), (w,width)
        assert abs(l('.file-preview article table').bounding_box()['width'] - width)<2
        assert l('.file-preview').evaluate('n=>n.scrollWidth<=n.clientWidth')
        widths.append((w,width))
    expect(button('引用选段')).to_be_disabled()
    p.keyboard.press('Control+f')
    search = p.get_by_placeholder('查找原文')
    expect(search).to_be_focused()
    search.fill('不存在的词')
    expect(l('.word-find')).to_contain_text('未找到')
    search.fill('付款')
    expect(l('.word-find')).to_contain_text('1 / 2')
    search.press('Enter')
    expect(l('.word-find')).to_contain_text('2 / 2')
    select_excerpt(l('.file-preview article p').last)
    shot('word-source')
    button('引用选段').click()
    expect(draft()).to_be_focused()
    assert draft().input_value() == '请复核这段文字\n「原稿.docx · old/原稿.docx」\n> 甲方应于收到验收单后十个工作日内完成付款。\n'
    assert not calls('send')
    expect(l('.file-preview')).to_have_count(0)
    select_chat(5)
    with p.expect_file_chooser() as fc:
        text('添加文件').click()
    fc.value.set_files({'name':'原稿.docx','mimeType':'application/octet-stream','buffer':blobs['原稿.docx']})
    text('起草文书').click()
    assert '起草文书' in draft().input_value() and not calls('send')
    l('.pending-preview').click()
    expect(l('.file-preview article')).to_contain_text('项目协作协议')
    p.keyboard.press('Escape')
    expect(l('.file-preview')).to_have_count(0)
    expect(l('.pending-preview')).to_have_count(1)
    return '文书引用及草稿通过，窗口 / 正文宽度（像素）' + str(widths)


@case('W19')
def pdf_page():
    select_chat(3)
    text('预览.pdf').click()
    text('下一页').click()
    expect(l('.file-preview')).to_contain_text('2 / 2')
    expect(button('下一页')).to_be_disabled()
    expect(l('.file-preview canvas')).to_have_attribute('width','360')
    text('引用此页').click()
    expect(draft()).to_have_value('「预览.pdf」 第 2 页\n')
    assert not calls('send')


@case('W20')
def code():
    with tempfile.TemporaryDirectory() as directory:
        patch = Path(directory) / '工作区 变更.patch'
        patch.write_bytes(('--- a/app.ts\n+++ b/app.ts\n@@ -12 +12 @@\n--- old\n+++ new\n'
                           '--- a/test.py\n+++ b/test.py\n@@ -5 +5 @@\n-before\n+after\n').encode())
        p.evaluate(r"""uri => {
            const task = structuredClone(testData.c0[1])
            const result = JSON.parse(task.toolCall.result)
            const link = '[查看变更](' + uri + ')'
            result.current_task_execution_result.data.result.权威简报内容 = link
            task.toolCall.result = JSON.stringify(result)
            testData.c3.splice(1, 0, task)
            testData.c3.at(-1).content += '\n\n' + link
        }""", patch.as_uri())
        select_chat(3)
        text('查看变更').click()
        expect(l('.file-preview .diff-add')).to_have_count(2)
        expect(l('.file-preview .diff-remove')).to_have_count(2)
        expect(l('.file-preview .diff-add').first.locator('span').last).to_have_text('12')
        expect(l('.file-preview .diff-remove').last.locator('span').first).to_have_text('5')
        expect(l('.file-preview').get_by_text('复制原文', exact=True)).to_have_count(0)
        expect(l('.file-preview').get_by_text('复制补丁', exact=True)).to_have_count(1)
        select_excerpt(l('.file-preview .diff-add').last, last=True)
        shot('patch')
        button('引用选段').click()
        expect(draft()).to_have_value('「工作区 变更.patch」\n> +after\n')
        expect(l('.file-preview')).to_have_count(0)
        text('查看变更').click()
        l('.viewer-title').get_by_role('button',name=re.compile(r'^编\s*辑$')).click()
        expect(l('.cm-content')).to_be_visible()
        assert calls('readText')[-1]['kind']=='local' and calls('readText')[-1]['path'].startswith('file:')
        button('关闭编辑器').click()
        text('查看输出').click()
        p.get_by_text('查看变更',exact=True).last.click()
        expect(l('.file-preview .diff-add')).to_have_count(2)
        l('.viewer-title').get_by_role('button',name=re.compile(r'^编\s*辑$')).click()
        expect(l('.cm-content')).to_be_visible()
        expect(l('.ant-modal:visible')).to_have_count(0)
        button('关闭编辑器').click()
        expect(l('.file-preview')).to_have_count(0)
        p.keyboard.press('Escape')
    expect(l('.diff-add')).to_contain_text('+after')
    expect(l('.diff-remove')).to_contain_text('-before')
    text('test.py').click()
    expect(l('.viewer-title').get_by_role('button',name=re.compile(r'^编\s*辑$'))).to_have_count(0)
    with p.expect_file_chooser() as fc:
        text('与本机文件对比').click()
    fc.value.set_files({'name':'next.py','mimeType':'text/plain','buffer':b'print("after")\n'})
    expect(l('.file-preview .diff-add')).to_contain_text('after')
    expect(l('.file-preview .diff-remove')).to_contain_text('before')
    shot('diff')
    p.keyboard.press('Escape')
    expect(l('.file-preview')).to_have_count(0)
    p.evaluate(r"""() => testData.c5.push({id:'large',role:'assistant',status:'success',
        content:'~~~diff\n@@ -0,0 +1,500 @@\n' + '+line\n'.repeat(500) + '~~~'})""")
    select_chat(5)
    expect(l('.diff-add')).to_have_count(399)
    l('.diff-view .ant-pagination-next button').click()
    expect(l('.diff-add')).to_have_count(101)
    expect(l('.diff-add').last.locator('span').last).to_have_text('500')
    assert not calls('send')


@case('W21')
def media():
    select_chat(3)
    import cv2
    import numpy as np
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory)/'sample.webm'
        writer = cv2.VideoWriter(str(path),cv2.VideoWriter_fourcc(*'VP80'),10,(100,60))
        assert writer.isOpened()
        for i in range(20):
            writer.write(np.full((60,100,3),i*10,dtype=np.uint8))
        writer.release()
        p.evaluate("v=>blobs['video.webm']=v",base64.b64encode(path.read_bytes()).decode())
    text('video.webm').click()
    p.wait_for_function("document.querySelector('video')?.videoWidth===100")
    assert l('video').evaluate("n=>n.paused && n.controls")
    l('video').evaluate("n=>n.play()")
    p.wait_for_function("document.querySelector('video').currentTime > 0.2")
    assert l('video').evaluate("n=>{n.pause();return n.paused}")


def transfer_files(action, names):
    result=draft().evaluate("""(el,[action,names])=>{
      const dt=new DataTransfer()
      for(const name of names)dt.items.add(new File(['test content'],name,{type:'text/plain'}))
      if(action==='paste')return el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}))
      for(const kind of ['dragenter','dragover','drop']){
        const accepted=el.dispatchEvent(new DragEvent(kind,{dataTransfer:dt,bubbles:true,cancelable:true}))
        if(accepted)return true
      }
      return false
    }""",[action,names])
    assert not result


@case('W22')
def clipboard():
    p.evaluate("""()=>{
      const canvas=document.createElement('canvas');canvas.width=32;canvas.height=12;
      const data=canvas.toDataURL()
      window.testData.c5=[{role:'assistant',id:'picture',createdAt:new Date().toISOString(),content:'![图]('+data+')',status:'success'}]
    }""")
    select_chat(5)
    l('.preview-thumb').first.click()
    button('放大').click()
    expect(l('.image-viewer')).to_contain_text('150%')
    l('.image-viewer').get_by_text('复制图片').click()
    p.wait_for_timeout(280)
    assert p.evaluate("""async()=>{
        const item=(await navigator.clipboard.read())[0]
        if(!item.types.includes('image/png'))return false
        const image=await createImageBitmap(await item.getType('image/png'))
        return image.width===32 && image.height===12
    }""")
    p.keyboard.press('Escape')
    expect(l('.image-viewer')).to_be_hidden()
    draft().fill('请一起检查')
    draft().press('Control+v')
    expect(l('.pending-files .preview-thumb')).to_have_count(1)
    l('.pending-files button[aria-label^="移除"]').click()
    expect(l('.pending-files')).to_have_count(0)
    transfer_files('paste',['合同.docx','明细.xlsx'])
    expect(l('.pending-files .pending-preview')).to_have_count(2)
    transfer_files('drop',['说明.txt','备注.md'])
    expect(l('.pending-files .pending-preview')).to_have_count(4)
    expect(draft()).to_have_value('请一起检查')
    expect(l('.compose-box')).to_have_attribute('data-dragging','false')
    for filename in ['合同.docx','明细.xlsx','说明.txt','备注.md']:
        button('移除 '+filename).click()
    expect(l('.pending-files')).to_have_count(0)
    assert not calls('send')
    with p.expect_file_chooser() as fc:
        text('添加文件').click()
    png=p.evaluate("""()=>{const c=document.createElement('canvas');c.width=120;c.height=120;return c.toDataURL().split(',')[1]}""")
    fc.value.set_files({'name':'draft.png','mimeType':'image/png','buffer':base64.b64decode(png)})
    l('.pending-files .preview-thumb').click()
    expect(l('.image-viewer')).to_be_visible()


@case('W23')
def old_path():
    select_chat(3)
    expect(l('.panel-actions')).not_to_contain_text('文件')
    panel('任务')
    p.set_viewport_size(dict(width=900,height=600))
    expect(l('.workspace-sidebar')).to_be_hidden()
    button('展开侧栏').click()
    expect(l('.workspace-inspector')).to_have_count(0)
    expect(l('.workspace-sidebar')).to_be_visible()


@case('W24')
def upload():
    select_chat(5)
    with p.expect_file_chooser() as fc:
        text('添加文件').click()
    fc.value.set_files({'name':'月报.xlsx','mimeType':'application/octet-stream','buffer':blobs['月报.xlsx']})
    expect(text('生成报表')).to_be_visible()
    shot('sheet-start')
    text('生成报表').click()
    assert '报表' in draft().input_value() and not calls('send')
    l('.pending-preview').click()
    expect(l('.sheet-scroll [data-address=A2]')).to_have_text('000001')
    expect(l('.sheet-scroll [data-address=D2]')).to_have_text('1,351.25')
    expect(l('.sheet-scroll [data-address=A8]')).to_have_count(0)
    expect(l('.sheet-scroll [data-address=E3]')).to_have_text('无缓存值')
    l('.sheet-scroll [data-address=E2]').click()
    expect(l('.cell-bar code')).to_have_text('=D2-C2')
    expect(l('.cell-value')).to_have_text('150.25')
    shot('sheet')
    p.set_viewport_size(dict(width=900,height=600))
    assert l('.file-preview').evaluate('n=>n.scrollWidth<=n.clientWidth')
    l('.sheet-bar .ant-pagination-next button').click()
    expect(button('引用单元格')).to_have_count(0)
    expect(l('.sheet-scroll [data-address=A57]')).to_have_text('000056')
    search = p.get_by_placeholder('查找内容或单元格')
    search.fill('000056')
    expect(l('.sheet-scroll tbody tr')).to_have_count(1)
    l('.sheet-title .ant-select').click()
    expect(text('隐藏草稿')).to_have_count(0)
    text('摘要').click()
    expect(search).to_have_value('')
    search.fill('aa7')
    expect(l('[data-address=AA7]')).to_have_attribute('aria-pressed','true')
    expect(l('[data-address=AA7]')).to_be_in_viewport()
    assert l('.sheet-scroll').evaluate('node=>node.scrollLeft>0')
    expect(l('.cell-bar strong')).to_have_text('AA7')
    text('引用单元格').click()
    assert '「月报.xlsx」 摘要!AA7  跨列编号' in draft().input_value()
    l('.pending-preview').click()
    l('[data-address=E2]').click()
    text('引用单元格').click()
    assert '本月明细!E2  150.25（=D2-C2，文件缓存值）' in draft().input_value()
    assert not calls('send')
    button('移除 月报.xlsx').click()
    draft().fill('')
    with p.expect_file_chooser() as fc:
        text('添加文件').click()
    fc.value.set_files({'name':'a.txt','mimeType':'text/plain','buffer':b'hello'})
    expect(button('发送')).to_be_enabled()
    expect(l('.pending-files')).to_contain_text('a.txt')
    select_chat(1)
    expect(l('.pending-files')).to_have_count(0)
    expect(button('发送')).to_be_disabled()


@case('W31')
def single_failure():
    notices=l('.ant-message-notice')
    p.evaluate("""() => {electronAPI.conversations.create=async()=>{throw Error('无法创建')}}""")
    draft().fill('请保留这条草稿')
    draft().press('Enter')
    expect(notices).to_have_count(1)
    expect(notices).to_contain_text('创建会话失败')
    expect(draft()).to_have_value('请保留这条草稿')
    expect(notices).to_have_count(0)
    with p.expect_file_chooser() as fc:
        text('添加文件').click()
    fc.value.set_files({'name':'note.txt','mimeType':'text/plain','buffer':b'example'})
    expect(notices).to_have_count(1)
    expect(notices).to_contain_text('创建会话失败')
    expect(draft()).to_have_value('请保留这条草稿')
    expect(l('.pending-files')).to_have_count(0)
    p.reload()
    select_chat(5)
    p.evaluate("""() => {
      window.attempts=0
      electronAPI.chat.send=async ({conversationId:id})=>{
        const fail=()=>emitChatError(id,'连接失败（请查看日志：log.txt）')
        if (++window.attempts===1) {fail();fail()} else setTimeout(fail,40)
        throw Error("Error invoking remote method 'chat:send': Error: 连接失败")
      }
    }""")
    draft().fill('稍后重试')
    for attempt in (1,2):
        draft().press('Enter')
        p.wait_for_function('n=>window.attempts===n',arg=attempt)
        p.wait_for_timeout(250)
        expect(notices).to_have_count(1)
        expect(notices).to_contain_text('连接失败')
        expect(notices).not_to_contain_text('invoking remote')
        expect(draft()).to_have_value('稍后重试')
        if attempt==1:
            expect(notices).to_contain_text('log.txt')
            expect(notices).to_have_count(0)
    p.evaluate("emitChatError('c5','连接失败，原因不同'); emitChatError('c1','连接失败')")
    expect(notices).to_have_count(3)
    return '发送与添加附件时创建失败、双通道正逆序、短错误、重试、不同原因及不同会话'


@case('W32')
def directory_defaults():
    expect(l('.panel-actions')).not_to_contain_text('文件')
    button('新建项目').click()
    p.get_by_placeholder('例如，季度报告').fill('服务器资料')
    p.get_by_role('switch',name='SSH 连接').click()
    p.get_by_placeholder('主机名或 IP 地址').fill('server.example')
    p.get_by_placeholder('远程用户名').fill('demo')
    expect(p.get_by_placeholder('粘贴本机文件夹路径')).to_be_disabled()
    expect(l('.project-form [aria-label="选择文件夹"]')).to_be_disabled()
    expect(l('.project-form')).not_to_contain_text('必填')
    expect(l('.ant-modal-footer .ant-btn-primary')).to_be_enabled()
    l('.ant-modal-footer .ant-btn-primary').click()
    button('新建对话').click()
    draft().fill('生成文档')
    expect(button('发送')).to_be_disabled()
    button('执行环境').click()
    expect(l('.ant-dropdown-menu-item').filter(has_text='本地模式')).to_have_count(0)
    l('.ant-dropdown-menu-item').filter(has_text='demo@server.example').click()
    expect(button('发送')).to_be_enabled()
    expect(l('.remote-root')).to_contain_text('~/')
    expect(l('.workspace-sidebar .remote-panel')).to_have_count(1)
    assert not calls('open')
    expect(l('.remote-address')).to_have_text('demo@server.example')
    button('发送').click()
    p.wait_for_function("calls.some(c=>c.send)")
    sent=calls('send')[-1]
    assert sent['executionTarget']['kind']=='ssh' and sent['executionTarget']['ssh']['directory']=='~/'
    assert sent['message']=='生成文档'
    return 'SSH 项目留空使用主目录，目录树展示，用户正文未插入路径'


def dock(title, container, x, y, side, cancel=False):
    box=l(title).first.bounding_box()
    rect=l(container).first.bounding_box()
    p.mouse.move(box['x']+box['width']*.52,box['y']+box['height']*.5)
    p.mouse.down()
    p.mouse.move(rect['x']+rect['width']*x,rect['y']+rect['height']*y,steps=8)
    expect(l('.dock-preview')).to_have_attribute('data-side',side)
    if cancel: p.keyboard.press('Escape')
    p.mouse.up()
    expect(l('.dock-preview')).to_have_count(0)

@case('W33')
def dock_tasks():
    select_chat(2)
    p.evaluate("testSignal('D')")
    dock('.brand','.workspace-stage',.95,.5,'right')
    assert l('.workspace-sidebar').bounding_box()['x']>1000
    panel('任务')
    dock('.task-heading','.workspace-content',.5,.95,'bottom')
    expect(l('.workspace-layout')).to_have_attribute('data-inspector','bottom')
    h=l('.workspace-inspector').bounding_box()['height']
    p.get_by_role('separator',name='详情栏高度').press('ArrowUp')
    assert l('.workspace-inspector').bounding_box()['height']>h
    l('.task-row').get_by_text('执行记录').click()
    field=p.get_by_placeholder('向此任务发送消息')
    field.fill('任务 D 草稿')
    dock('.record-title','.workspace-content',.03,.5,'left',True)
    expect(field).to_have_value('任务 D 草稿')
    expect(l('.workspace-layout')).to_have_attribute('data-inspector','bottom')
    dock('.record-title','.workspace-content',.03,.5,'left')
    assert l('.executor-record').bounding_box()['x']==0
    expect(field).to_have_value('任务 D 草稿')
    p.reload()
    expect(l('.workspace-layout')).to_have_attribute('data-sidebar','right')
    expect(l('.workspace-layout')).to_have_attribute('data-inspector','left')
    button('对话导航布局').click()
    text('恢复默认布局').click()
    expect(l('.workspace-layout')).to_have_attribute('data-sidebar','left')
    expect(l('.workspace-layout')).to_have_attribute('data-inspector','right')
    assert not p.evaluate("localStorage.getItem('delepi.layout.inspector.height')")

@case('W34')
def dock_editor():
    p.evaluate("""localStorage.setItem('delepi.workspace.projects.v1', JSON.stringify([
      {id:'a',name:'年度报表',path:'/work/report',ids:['c1']}
    ]))""")
    p.reload()
    select_chat(1)
    l('.project-link').click()
    text('预算.json').click()
    l('.cm-content').press('Control+End')
    p.keyboard.insert_text('test')
    dock('.editor-heading','.workspace-layout',.5,.97,'bottom')
    expect(l('.text-editor')).to_have_attribute('data-docked','true')
    expect(l('.workspace-sidebar .remote-list')).to_be_in_viewport()
    expect(l('.cm-content')).to_contain_text('test')
    h=l('.text-editor').bounding_box()['height']
    p.get_by_role('separator',name='编辑区高度').press('ArrowDown')
    assert l('.text-editor').bounding_box()['height']<h
    expect(draft()).to_be_in_viewport()
    shot('bottom-editor')
    dock('.editor-heading','.workspace-layout',.03,.5,'left')
    assert l('.text-editor').bounding_box()['x']==0
    expect(l('.workspace-sidebar .remote-list')).to_be_in_viewport()
    expect(l('.cm-content')).to_contain_text('test')
    l('.cm-content').press('Control+z')
    expect(l('.editor-save')).to_be_disabled()
    button('关闭编辑器').click()
    text('预算.json').click()
    expect(l('.text-editor')).to_have_attribute('data-docked','true')

@case('W35')
def git_changes():
    p.evaluate("""localStorage.setItem('delepi.workspace.projects.v1', JSON.stringify([
      {id:'a',name:'年度报表',path:'/work/report',ids:['c1']}
    ]))""")
    p.reload()
    select_chat(1)
    l('.project-link').click()
    button('查看更改').click()
    expect(l('.remote-root')).to_contain_text('/work/report')
    expect(l('.remote-list')).to_be_visible()
    expect(l('.remote-list')).to_contain_text('季度报告.docx')
    expect(l('.change-file')).to_have_count(3)
    expect(l('.change-file b')).to_have_text(['M','A','D'])
    for idx, label in enumerate(['修改','新增','删除']):
        expect(l('.change-file b').nth(idx)).to_have_attribute('title',label)
    assert not calls('versions')
    for i, name in enumerate(['预算.json','资料/说明.md','旧版.txt']):
        l('.change-file').nth(i).click()
        expect(l('.project-versions .diff-view')).to_contain_text(name+' 当前内容')
        assert calls('versions')[-1]['relative']==name
    l('.change-file').first.click()
    expect(l('.project-versions .diff-view')).to_contain_text('预算.json 当前内容')
    l('.version-toolbar .ant-select').click()
    l('.ant-select-item-option-content').filter(has_text='初稿').click()
    expect(l('.project-versions .diff-remove')).to_contain_text('初稿')
    p.wait_for_timeout(360)
    assert abs(l('.project-versions').bounding_box()['x'] - l('.workspace-sidebar').bounding_box()['width']) < 2
    assert not any(e['action']=='save' for e in calls('versions'))
    shot('git-changes')
    p.get_by_label('提交说明').fill('确认本期')
    button('提交此文件').click()
    expect(l('.version-comparison')).to_contain_text('已提交')
    assert calls('versions')[-1]==dict(target='/work/report',relative='预算.json',action='save',
        message='确认本期',last='abcd001',version='v1')
    p.keyboard.press('Escape')
    expect(l('.project-versions')).to_have_count(0)
    button('收起更改').click()
    expect(l('.remote-list')).to_be_visible()
    text('预算.json').click()
    expect(l('.cm-content')).to_be_visible()
    button('版本记录 预算.json').click()
    expect(l('.project-versions')).to_be_visible()
    p.keyboard.press('Escape')
    expect(l('.project-versions')).to_have_count(0)
    expect(l('.cm-content')).to_be_visible()
    l('.remote-list').get_by_text('季度报告.docx',exact=True).click(button='right')
    l('.ant-dropdown-menu:visible').get_by_text('版本记录',exact=True).click()
    expect(l('.version-heading')).to_contain_text('季度报告.docx')
    expect(l('.version-comparison')).to_contain_text('暂不支持内容对比')
    expect(l('.diff-add')).to_have_count(0)
    assert calls('versions')[-1]['relative']=='季度报告.docx'
    p.keyboard.press('Escape')
    expect(l('.project-versions')).to_have_count(0)
    expect(l('.cm-content')).to_be_visible()

@case('W36')
def project_root():
    # 使用真实的项目目录读取函数，只查询当前源码树的文件名。
    project = base.parent
    p.set_viewport_size({'width':1480,'height':1080})
    folders = [project, project/'src', project/'src'/'main', project/'src'/'main'/'tools']
    js = """
      const source = require('esbuild').buildSync({
        entryPoints: ['src/main/modules/project-files/local.ts'],
        bundle: true, platform:'node', format:'cjs', write:false,
      }).outputFiles[0].text
      const mod={exports:{}}
      new Function('module','require',source)(mod,require)
      Promise.all(process.argv.slice(1).map(mod.exports.listLocal)).then(data=>console.log(JSON.stringify(data)))
    """
    data = json.loads(subprocess.check_output(['node','-e',js,*map(str,folders)],cwd=project))
    assert [d['directory'] for d in data] == list(map(str,folders))
    p.evaluate("""root=>localStorage.setItem('delepi.workspace.projects.v1',JSON.stringify([
      {id:'workspace',name:'Delepi',path:root,ids:['c0']}
    ]))""",str(project))
    p.reload()
    p.evaluate("""data=>{electronAPI.projectFiles.list=async file=>{
      window.calls.push({tree:file.path})
      return data.find(d=>d.directory===file.path) || {error:'未知路径'}
    }}""",data)
    select_chat(0)
    l('.project-link').click()
    expect(l('.remote-root')).to_contain_text(str(project))
    expect(l('.remote-list > .remote-row')).to_have_count(len(data[0]['entries']))
    for folder in folders[1:]:
        l('.remote-list').get_by_title(str(folder),exact=True).click()
    item=l('.remote-list').get_by_title(str(folders[-1]/'git.ts'),exact=True)
    expect(item).to_be_visible()
    l('.remote-list').get_by_title(str(folders[1]),exact=True).evaluate("node=>node.scrollIntoView({block:'start'})")
    p.mouse.move(580,50)
    assert calls('tree')==list(map(str,folders))
    assert not calls('versions') and not calls('changes')
    shot('real-project')
    p.get_by_role('tab',name='历史对话').click()
    p.get_by_role('tab',name='项目文件').click()
    expect(l('.remote-root')).to_contain_text(str(project))
    return '本机项目根目录逐层读取到 src/main/tools/git.ts，未依赖会话产物或 Git 列表'

@case('W37')
def edit_tree():
    p.evaluate("""() => {
      const rows={'/work':[]}
      electronAPI.projectFiles.list=async f=>({directory:f.path,entries:structuredClone(rows[f.path]||[])})
      electronAPI.projectFiles.modify=async r=>{
        calls.push({modify:r})
        const dir=r.target+(r.relative?'/'+r.relative:'')
        if (r.action.startsWith('new')) {
          if(rows[dir].some(x=>x.name===r.name))return {error:'已有同名文件或文件夹'}
          rows[dir].push({name:r.name,type:r.action==='newFile'?'file':'directory'})
          if (r.directory)rows[dir+'/'+r.name]=[]
        } else {
          const i=dir.lastIndexOf('/'), files=rows[dir.slice(0,i)]
          const idx=files.findIndex(x=>x.name===dir.slice(i+1))
          if(r.action==='delete')files.splice(idx,1)
          else {rows[dir.slice(0,i+1)+r.name]=rows[dir];files[idx].name=r.name}
        }
        return {ok:true}
      }
    }""")
    button('新建项目').click()
    p.get_by_placeholder('例如，季度报告').fill('文件操作')
    p.get_by_placeholder('粘贴本机文件夹路径').fill('/work')
    l('.ant-modal-footer .ant-btn-primary').click()
    expect(l('.remote-root')).to_contain_text('/work')
    assert calls('versions')==[dict(action='init',target='/work')]
    def enter(name):
        node=l('.tree-form input')
        node.fill(name)
        node.press('Enter')
    button('新建文件夹').click()
    enter('资料')
    text('资料').click(button='right')
    l('.ant-dropdown-menu:visible').get_by_text('新建文件',exact=True).click()
    enter('索引.md')
    expect(text('索引.md')).to_be_visible()
    expect(l('.ant-dropdown-menu:visible')).to_have_count(0)
    text('索引.md').click(button='right')
    l('.ant-dropdown-menu:visible').get_by_text('重命名',exact=True).click()
    enter('说明.md')
    expect(text('说明.md')).to_be_visible()
    expect(l('.ant-dropdown-menu:visible')).to_have_count(0)
    button('新建文件夹').click()
    enter('资料')
    expect(l('.tree-form [role=alert]')).to_contain_text('同名')
    l('.tree-form input').press('Escape')
    expect(l('.tree-form')).to_have_count(0)
    l('.remote-folder .remote-name').press('F2')
    enter('清单')
    expect(text('清单')).to_be_visible()
    text('清单').click()
    expect(text('说明.md')).to_be_visible()
    l('.remote-file .remote-name').press('Delete')
    l('.ant-modal-footer .ant-btn-default').click()
    expect(text('说明.md')).to_be_visible()
    assert not any(x['action']=='delete' for x in calls('modify'))
    l('.remote-folder .remote-name').press('Delete')
    l('.ant-modal-footer .ant-btn-dangerous').click()
    expect(text('清单')).to_have_count(0)
    assert calls('modify')[-1]==dict(action='delete',target='/work',relative='清单',directory=True)

def open_test_project():
    p.evaluate("""localStorage.setItem('delepi.workspace.projects.v1', JSON.stringify([
      {id:'a',name:'年度报表',path:'/work/report',ids:['c1'],
        ssh:{host:'linux.example',port:22,username:'dev',directory:'/srv/report'}}
    ]))""")
    p.reload()
    p.evaluate("""() => {
      const list = electronAPI.projectFiles.list
      electronAPI.projectFiles.list = async f => f.kind==='ssh' ? list(f) : {
        directory:f.path,entries:['README.md','明细.markdown','预算.json','季度报告.docx'].map(name=>({name,type:'file'}))
      }
    }""")
    select_chat(1)
    l('.project-link').click()
    expect(l('.remote-root')).to_contain_text('/work/report')

@case('W38')
def editor_groups():
    open_test_project()
    def tree(name):
        return l('.remote-list').get_by_text(name,exact=True)
    visible=l('.text-editor:visible')
    code=visible.locator('.cm-content')
    tree('README.md').click()
    expect(visible.locator('.editor-language')).to_have_text('Markdown')
    code.press('Control+End')
    p.keyboard.insert_text('\n\n## 审核意见\n\n')
    p.keyboard.type('~~~py')
    expect(l('.cm-completionLabel').first).to_have_text('python')
    p.wait_for_timeout(150)
    p.keyboard.press('Tab')
    expect(code).to_contain_text('~~~python')
    tree('明细.markdown').click()
    expect(visible.locator('.editor-language')).to_have_text('Markdown')
    expect(l('.editor-tab[data-dirty=true]')).to_have_count(1)
    l('.remote-file .remote-name').filter(has_text='README.md').press('Delete')
    expect(l('.ant-modal')).to_have_count(0)
    expect(l('.editor-tab[data-dirty=true]')).to_have_count(1)
    tree('README.md').click()
    expect(code).to_contain_text('审核意见')
    assert len(calls('readText'))==2
    code.press('Control+s')
    expect(visible.locator('.editor-save')).to_be_disabled()
    assert calls('savedText')[-1]['draft']['text'].endswith('~~~python')
    button('切换浏览目录').click()
    l('.ant-dropdown-menu-item').filter(has_text='远端目录').first.click()
    tree('README.md').click()
    expect(visible.locator('.editor-bar')).to_contain_text('dev@linux.example')
    expect(code).not_to_contain_text('审核意见')
    code.press('Control+End')
    p.keyboard.insert_text(' · 远端草稿')
    expect(l('.editor-tab')).to_have_count(3)
    tab=l('.editor-tab[data-active=true] [role=tab]')
    tab.drag_to(l('.editor-workspace'),target_position={'x':210,'y':650})
    expect(visible).to_have_count(2)
    expect(p.get_by_role('separator',name='编辑窗口分隔条')).to_have_attribute('aria-orientation','horizontal')
    p.get_by_role('separator',name='编辑窗口分隔条').press('ArrowDown')
    left=l('.text-editor[data-group="0"]:visible')
    right=l('.text-editor[data-group="1"]:visible')
    left.get_by_role('tab',name='README.md',exact=False).click()
    expect(left.locator('.cm-content')).to_contain_text('审核意见')
    expect(right.locator('.cm-content')).to_contain_text('远端草稿')
    right.get_by_role('button',name='放大编辑区').click()
    expect(p.get_by_role('separator',name='编辑窗口分隔条')).to_have_attribute('aria-orientation','vertical')
    shot('editor-groups')
    right.locator('.cm-content').press('Control+z')
    expect(right.locator('.cm-content')).not_to_contain_text('远端草稿')
    right.locator('.cm-content').press('Control+y')
    right.locator('.cm-content').press('Control+s')
    expect(right.locator('.editor-save')).to_be_disabled()
    assert calls('savedText')[-1]['file']['kind']=='ssh' and calls('savedText')[-1]['file']['relative']=='README.md'
    right.get_by_role('button',name='合并编辑窗口').click()
    expect(visible).to_have_count(1)
    expect(code).to_contain_text('远端草稿')
    button('分开显示').click()
    expect(visible).to_have_count(2)
    right.get_by_role('button',name='关闭编辑器').click()
    expect(visible).to_have_count(1)
    p.set_viewport_size({'width':900,'height':700})
    button('收起编辑器').click()
    expect(visible).to_have_count(0)
    button('返回编辑器').click()
    expect(visible).to_have_count(1)
    expect(l('.editor-tab')).to_have_count(2)
    return 'Markdown 补全与保存、同名跨环境、后台文件保护、拖动分组、分隔条、合并和窄窗恢复'

@case('W39')
def unavailable_root():
    open_test_project()
    button('执行环境').click()
    text('本地模式').click()
    draft().fill('请继续检查')
    l('.remote-list').get_by_text('README.md',exact=True).click()
    code=l('.cm-content')
    code.press('Control+End')
    p.keyboard.insert_text(' · 仍在编辑')
    p.evaluate("""() => {window.rootProblem='本机项目目录不存在或已移动';window.dispatchEvent(new Event('focus'))}""")
    issue=l('.root-problem')
    expect(issue).to_contain_text('本机项目目录不存在')
    expect(issue).to_contain_text('/work/report')
    expect(button('新建文件夹')).to_have_count(0)
    expect(button('查看更改')).to_have_count(0)
    expect(button('发送')).to_be_disabled()
    expect(code).to_contain_text('仍在编辑')
    expect(draft()).to_have_value('请继续检查')
    button('编辑项目').click()
    expect(p.get_by_placeholder('粘贴本机文件夹路径')).to_have_value('/work/report')
    p.keyboard.press('Escape')
    expect(l('.ant-modal')).to_have_count(0)
    p.evaluate("""() => { window.rootProblem='';window.dispatchEvent(new Event('focus')) }""")
    expect(l('.remote-root')).to_contain_text('/work/report')
    expect(button('发送')).to_be_enabled()
    button('执行环境').click()
    l('.ant-dropdown-menu-item').filter(has_text='dev@linux.example').click()
    expect(l('.remote-root')).to_contain_text('/srv/report')
    p.evaluate("window.rootProblem='远端项目目录不存在或已移动'")
    draft().press('Enter')
    expect(issue).to_contain_text('远端项目目录不存在')
    expect(button('发送')).to_be_disabled()
    expect(l('.ant-message-notice')).to_have_count(0)
    expect(draft()).to_have_value('请继续检查')
    assert not calls('send') and not calls('modify')
    assert calls('rootCheck')[-1]['host']=='linux.example'
    assert l('.compose-bar').evaluate("el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().height<48")
    shot('root-missing')
    p.evaluate("window.rootProblem='连接超时，请检查网络及端口'")
    issue.get_by_role('button',name='重试').click()
    expect(issue).to_contain_text('连接超时')
    expect(issue).not_to_contain_text('不存在')
    p.evaluate("""() => {window.rootProblem='';window.dispatchEvent(new Event('focus'))}""")
    expect(l('.remote-root')).to_contain_text('/srv/report')
    expect(button('发送')).to_be_enabled()
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.conversation-open')).to_have_count(1)
    expect(code).to_contain_text('仍在编辑')
    assert not calls('send') and not calls('modify')
    return '本机外移、远端发送前失效、断线、重试、历史对话及草稿保留'

@case('W40')
def sales_example():
    from openpyxl import load_workbook
    path=base.parent/'examples'/'sales.xlsx'
    rows=list(load_workbook(path,data_only=True).active.values)[1:]
    assert len(rows)==6 and all(r[4]==r[3]-r[2] for r in rows)
    assert [sum(r[c] for r in rows) for c in [2,3]]==[100000,112000]
    assert [sum(r[4] for r in rows if r[0]==channel) for channel in ['网店','门店','经销']]==[9000,5000,-2000]
    p.evaluate("""localStorage.setItem('delepi.workspace.projects.v1',JSON.stringify([
      {id:'sales',name:'经营分析',path:'/work/sales',ids:['c6','c2']},
      {id:'legal',name:'合同审阅',path:'/work/legal',ids:['c4']},
      {id:'team',name:'团队周报',path:'/work/team',ids:['c1','c3']}
    ]))""")
    p.reload()
    p.set_viewport_size({'width':1440,'height':1050})
    p.evaluate(r"""([size,blob])=>{
      blobs['sales.xlsx']=blob
      const [user,task,answer]=structuredClone(testData.c0)
      user.content='请按渠道对比 10 月和 11 月的销售额，核对合计，找出增长的主要来源。'
      user.attachments=[{name:'sales.xlsx',size,id:'sales',storageKey:'old/sales.xlsx',contentType:'application/octet-stream'}]
      task.toolCall.arguments=JSON.stringify({task_name:'汇总六条销售明细',member_nickname:'小林'})
      const check=structuredClone(task)
      check.id='review'
      check.toolCall.callId='review'
      check.toolCall.arguments=JSON.stringify({task_name:'复核渠道增减额与合计',member_nickname:'小周'})
      answer.content='## 11 月销售额环比增长 12%\n\n网店贡献了 **75% 的净增长**。门店增加 5,000 元，经销减少 2,000 元。\n\n| 渠道 | 10 月（元） | 11 月（元） | 增减额（元） |\n|---|---:|---:|---:|\n| 网店 | 40,000 | 49,000 | +9,000 |\n| 门店 | 35,000 | 40,000 | +5,000 |\n| 经销 | 25,000 | 23,000 | −2,000 |\n| **合计** | **100,000** | **112,000** | **+12,000** |\n\n网店增加 9,000 元，除以三个渠道的净增额 12,000 元，得到 75%。'
      electronAPI.conversations.getMessages=async()=>[user,task,check,answer]
    }""",[path.stat().st_size,base64.b64encode(path.read_bytes()).decode()])
    select_chat(6)
    expect(text('复核渠道增减额与合计')).to_be_visible()
    expect(text('112,000')).to_be_visible()
    p.mouse.move(1,1)
    shot('sales-workspace')
    text('sales.xlsx').click()
    l('.sheet-scroll [data-address=E2]').click()
    expect(l('.cell-bar code')).to_have_text('=D2-C2')
    expect(l('.cell-value')).to_have_text('6,000.00')
    shot('sales-sheet')
    button('引用单元格').click()
    expect(draft()).to_have_value(re.compile(r'sales\.xlsx.*销售明细!E2',re.DOTALL))
    return '实际示例工作簿的六行数据、月合计、渠道净增及 E2 公式引用通过，任务记录为演示数据'

def assert_loading_motion(icons,count=1):
    expect(icons).to_have_count(count)
    for i in range(count):
        expect(icons.nth(i)).to_be_visible()
    for mode in ('no-preference','reduce'):
        p.emulate_media(reduced_motion=mode)
        # 检查实际帧的朝向，不能只看类名或 animation-play-state。
        durations=icons.evaluate_all("""async icons => {
            const sample = () => icons.map(icon => {
                const style = getComputedStyle(icon)
                const m = new DOMMatrixReadOnly(style.transform)
                return [parseFloat(style.animationDuration), Math.atan2(m.b,m.a)]
            })
            const values = [sample()]
            for (let i=0;i<4;i++) {
                await new Promise(r=>setTimeout(r,110))
                values.push(sample())
            }
            return icons.map((icon,i)=>[values[0][i][0], Math.max(...values.map(v=>
                Math.abs(Math.sin((v[i][1]-values[0][i][1])/2))))])
        }""")
        assert len(durations)==count and all(.8<=d<=2.5 and turn>.25 for d,turn in durations), (mode,durations)
    dots=icons.locator('.ant-spin-dot-item')
    if dots.count():
        shades=dots.evaluate_all("xs=>xs.map(x=>[getComputedStyle(x).animationName,getComputedStyle(x).opacity])")
        assert all(name=='none' for name,_ in shades) and len({opacity for _,opacity in shades})==4, shades


def defer_request(method):
    p.evaluate("""method => {
        const [service,key]=method.split('.')
        const api=electronAPI[service], original=api[key]
        const pending=new Promise(resolve=>window.releaseRequest=()=>{
            api[key]=original
            resolve()
        })
        api[key]=async (...args)=>{await pending;return original(...args)}
    }""",method)


def check_wait(selector):
    icons=l(selector)
    assert_loading_motion(icons)
    p.evaluate('releaseRequest()')
    expect(icons).to_have_count(0)


@case('W41')
def running_indicators():
    select_chat(2)
    p.evaluate("""() => {
        const get = electronAPI.executor.getTaskRecord
        electronAPI.executor.getTaskRecord = async request => {
            const result = structuredClone(await get(request))
            if (result.status === 'running') {
                const tool = result.entries[0]
                tool.status = 'running'
                delete tool.finishedAt
                result.entries.push(
                    {kind:'thinking',seq:2,startedAt:tool.startedAt,text:'核对内容',status:'running'},
                    {kind:'notice',seq:3,createdAt:tool.startedAt,type:'context-compression',status:'in-progress',text:'整理上下文'}
                )
            }
            return result
        }
        testSignal('A')
    }""")
    button('查看任务执行记录').click()
    icons=l('.chat-delegate-card .anticon-loading, .executor-record .anticon-loading')
    assert_loading_motion(icons,4)
    p.evaluate("testSignal('A','completed')")
    expect(p.get_by_placeholder('任务已结束')).to_be_disabled()
    expect(icons).to_have_count(0)
    return '任务卡、工具、思考、压缩在两种动效设置下均转动，结束后移除'


@case('W42')
def project_loading():
    open_test_project()
    defer_request('projectFiles.changes')
    button('查看更改').click()
    check_wait('.project-changes .ant-spin-dot-spin')
    expect(l('.change-file')).to_have_count(3)
    button('收起更改').click()
    button('切换浏览目录').click()
    l('.ant-dropdown-menu-item').filter(has_text='远端目录').first.click()
    expect(l('.remote-root')).to_contain_text('/srv/report')
    defer_request('projectFiles.list')
    text('src').click()
    check_wait('.remote-folder .anticon-loading')
    expect(text('App.tsx')).to_be_visible()
    defer_request('projectFiles.list')
    text('assets').click()
    check_wait('.remote-folder .anticon-loading')
    expect(l('.remote-state[role=alert]')).to_contain_text('无法读取目录')
    p.evaluate('window.allowAssets=true')
    defer_request('projectFiles.list')
    button('重试').click()
    check_wait('.remote-folder .anticon-loading')
    expect(text('空目录')).to_be_visible()
    defer_request('projectFiles.readText')
    l('.remote-list').get_by_text('README.md',exact=True).click()
    check_wait('.editor-body .ant-spin-dot-spin')
    code=l('.cm-content')
    code.press('Control+End')
    p.keyboard.insert_text('补充')
    defer_request('projectFiles.saveText')
    code.press('Control+s')
    check_wait('.editor-save .anticon-loading')
    expect(l('.editor-save')).to_be_disabled()
    return '更改列表、远端目录读取和失败重试、编辑器读写在等待时转动，完成后移除'


@case('W43')
def message_loading():
    defer_request('conversations.getMessages')
    select_chat(3)
    check_wait('.timeline-scroll .ant-spin-dot-spin')
    defer_request('file.read')
    text('原稿.docx').click()
    check_wait('.file-viewer .ant-spin-dot-spin')
    expect(l('.file-preview article')).to_contain_text('示例合同')
    p.keyboard.press('Escape')
    select_chat(5)
    p.evaluate("streamThought('c5','','')")
    assert_loading_motion(l('.timeline-scroll .ant-spin-dot-spin'))
    p.evaluate("streamThought('c5','正在核对条款')")
    assert_loading_motion(l('.ant-think .anticon-loading'))
    expect(l('.timeline-scroll .ant-spin-dot-spin')).to_have_count(0)
    p.evaluate("finishRun('c5')")
    expect(l('.ant-think .anticon-loading')).to_have_count(0)
    return '历史对话、Word 预览、等待首段回复和流式思考均转动，切换和结束后无残留'


@case('W44')
def settings_loading():
    select_chat(0)
    defer_request('config.listProfiles')
    open_model()
    check_wait('.profile-bar .anticon-loading')
    p.keyboard.press('Escape')
    defer_request('memory.list')
    text('记忆管理').click()
    check_wait('.ant-table-wrapper .ant-spin-dot-spin')
    expect(l('.memory-summary').first).to_be_visible()
    p.keyboard.press('Escape')
    defer_request('team.list')
    text('人员与技能').click()
    check_wait('.ant-table-wrapper .ant-spin-dot-spin')
    defer_request('team.update')
    toggle=p.get_by_role('switch',name='启用 小林')
    toggle.click()
    check_wait('.ant-switch .anticon-loading')
    expect(toggle).not_to_be_checked()
    return '模型方案、记忆、人员列表及启用开关均在等待时转动，响应后恢复'


@case('W45')
def update_loading():
    # 更新只注入状态，不访问更新源或调用下载接口。
    p.evaluate("emitUpdate({phase:'checking',promptKind:'available'})")
    spin=l('.ant-modal .ant-spin-dot-spin')
    assert_loading_motion(spin)
    progress=l('.ant-modal .ant-progress-status-active')
    for received in (25,80):
        p.evaluate("""n=>emitUpdate({phase:'downloading',promptKind:'available',
            progress:{receivedBytes:n,totalBytes:100}})""",received)
        expect(spin).to_have_count(0)
        expect(progress).to_have_attribute('aria-valuenow',str(received))
        expect(l('.ant-modal-body')).to_contain_text(str(received)+'%（')
    p.evaluate("emitUpdate({phase:'downloaded',promptKind:'downloaded',latestVersion:'1.0.0'})")
    expect(progress).to_have_count(0)
    expect(l('.ant-modal-body')).to_contain_text('已下载')
    return '检查更新时图标转动，下载进度随模拟字节数从 25% 变到 80%，下载结束后进度条移除'

def project_set(*projects):
    p.evaluate("(items)=>localStorage.setItem('delepi.workspace.projects.v1',JSON.stringify(items))",projects)
    p.reload()
    expect(p.get_by_role('combobox',name='切换项目')).to_be_enabled()
    p.evaluate("""()=>{
        const c=electronAPI.conversations, create=c.create, upload=electronAPI.file.upload
        c.create=async (...args)=>{const item=await create(...args);calls.push({created:item.id});return item}
        electronAPI.file.upload=f=>{calls.push({uploaded:f.conversationId});return upload(f)}
    }""")


def choose_project(name):
    l('.project-filter .ant-select').click()
    l('.ant-select-item-option-content:visible').filter(has_text=re.compile('^'+re.escape(name)+'$')).first.click()


def members(project):
    return p.evaluate("id=>JSON.parse(localStorage.getItem('delepi.workspace.projects.v1')).find(p=>p.id===id).ids",project)


def header(expected):
    expect(l('.workspace-title')).to_have_attribute('title',expected)


@case('W46')
def first_send_then_project():
    # 归属数组刻意倒序，c1 和 c3 同名，须验证实际正文和会话 ID。
    project_set(dict(id='a',name='报表',path='/work/reports',ids=['c3','c1']),
                dict(id='b',name='合同',path='/work/contracts',ids=['c4']))
    draft().fill('先在首页发一条')
    draft().press('Enter')
    p.wait_for_function("calls.some(c=>c.send?.conversationId==='z1')")
    p.evaluate("""()=>{
        testData.z1=[{id:'first',role:'assistant',content:'首页答复'.repeat(200),createdAt:new Date().toISOString(),status:'success'}]
        finishRun('z1')
    }""")
    expect(l('.timeline-scroll')).to_contain_text('首页答复')
    draft().fill('首页的后续问题')
    choose_project('报表')
    header('报表 / 项目周报格式调整')
    expect(l('.timeline-scroll')).to_contain_text('检查格式与标题层级')
    expect(l('.timeline-scroll')).not_to_contain_text('首页答复')
    assert calls('load')[-1]=='c1'
    expect(draft()).to_have_value('')
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.conversation-open').first).to_have_attribute('aria-current','page')
    select_chat(1)
    expect(l('.timeline-scroll')).to_contain_text('原稿.docx')
    draft().fill('保留合同草稿')
    choose_project('合同')
    header('合同 / 比较两版合同差异')
    choose_project('报表')
    expect(draft()).to_have_value('保留合同草稿')
    assert calls('load')[-1]=='c3'
    choose_project('全部项目')
    count=len(calls('load'))
    choose_project('报表')
    assert len(calls('load'))==count
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.conversation-open').nth(1)).to_have_attribute('aria-current','page')
    shot('nav-history')
    choose_project('未归类')
    header('新对话')
    expect(draft()).to_have_value('首页的后续问题')
    assert members('a')==['c3','c1'] and members('b')==['c4'] and calls('created')==['z1']
    return '首页长回复切到最近更新，两个同名会话按 ID 恢复，当前会话匹配时无重复加载，原对话仍未归类'


@case('W47')
def no_conversations():
    project_set(dict(id='a',name='年报',path='/work/year',ids=[]),
                dict(id='b',name='投标材料',path='/work/bid',ids=['deleted']))
    draft().fill('首页备忘')
    for name,value in [('年报','本年度数据'),('投标材料','投标文件')]:
        choose_project(name)
        header(name+' / 新对话')
        expect(l('.start-heading')).to_be_visible()
        expect(draft()).to_have_value('')
        expect(button('发送')).to_be_disabled()
        if name=='年报':
            for w,h in [(900,600),(1366,820),(1920,1080)]:
                p.set_viewport_size(dict(width=w,height=h))
                assert p.evaluate('document.documentElement.scrollWidth<=innerWidth')
                expect(button('发送')).to_be_in_viewport()
                expect(l('.project-link')).to_be_in_viewport()
                if w!=1920: shot('nav-empty-'+str(w))
            p.set_viewport_size(dict(width=1366,height=820))
        p.get_by_role('tab',name='历史对话').click()
        expect(l('.history-empty')).to_have_text('此项目暂无对话')
        expect(l('.conversation-open')).to_have_count(0)
        draft().fill(value)
    choose_project('全部项目')
    expect(draft()).to_have_value('首页备忘')
    choose_project('投标材料')
    expect(draft()).to_have_value('投标文件')
    choose_project('年报')
    expect(draft()).to_have_value('本年度数据')
    assert not calls('load') and not calls('created')
    button('发送').click()
    p.wait_for_function("calls.some(c=>c.send)")
    sent=calls('send')[-1]
    assert (sent['conversationId'],sent['executionTarget'],sent['message'])==('z1',{'kind':'local','projectDirectory':'/work/year'},'本年度数据')
    assert members('a')==['z1'] and calls('created')==['z1']
    p.evaluate("finishRun('z1')")
    choose_project('投标材料')
    expect(draft()).to_have_value('投标文件')
    transfer_files('paste',['说明.txt'])
    expect(l('.file-chip')).to_contain_text('说明.txt')
    expect(draft()).to_have_value('投标文件')
    assert members('b')==['deleted','z2'] and calls('uploaded')==['z2']
    choose_project('年报')
    expect(l('.file-chip')).to_have_count(0)
    expect(draft()).to_have_value('')
    assert calls('created')==['z1','z2'] and not calls('abort')
    return '无记录和只剩无效 ID 均显示项目输入页，三处草稿互相隔离，首次发送与粘贴各只创建一次；三个窗口尺寸可见'


@case('W48')
def late_messages():
    project_set(dict(id='a',name='报表',path='/work/reports',ids=['c1']),
                dict(id='b',name='空项目',path='/work/empty',ids=[]),
                dict(id='c',name='协议',path='/work/law',ids=['c3']))
    choose_project('协议')
    expect(l('.timeline-scroll')).to_contain_text('原稿.docx')
    defer_request('conversations.getMessages')
    choose_project('报表')
    expect(l('.timeline-scroll .ant-spin-dot-spin')).to_be_visible()
    choose_project('空项目')
    header('空项目 / 新对话')
    expect(l('.start-heading')).to_be_visible()
    draft().fill('不等报表')
    choose_project('协议')
    expect(l('.timeline-scroll')).to_contain_text('原稿.docx')
    expect(l('.timeline-scroll .ant-spin-dot-spin')).to_have_count(0)
    p.evaluate('releaseRequest()')
    p.wait_for_function("calls.some(c=>c.load==='c1')")
    expect(l('.timeline-scroll')).to_contain_text('原稿.docx')
    expect(l('.timeline-scroll')).not_to_contain_text('检查格式与标题层级')
    choose_project('空项目')
    expect(draft()).to_have_value('不等报表')
    assert not calls('created')
    return '先延迟报表加载，再切空项目、已缓存项目，两处都不继承等待状态，旧响应不能覆盖正文'


@case('W49')
def remote_navigation():
    ssh=dict(host='linux.example',port=22,username='dev',directory='/srv/report')
    p.evaluate("localStorage.setItem('delepi.execution.v1.c1',JSON.stringify(['a','linux.example',22,'dev','/srv/report']))")
    project_set(dict(id='a',name='双环境',path='/work/reports',ssh=ssh,ids=['c1']),
                dict(id='b',name='远端新项目',path='',ssh=ssh,ids=[]))
    choose_project('双环境')
    header('双环境 / 项目周报格式调整')
    expect(l('.remote-address')).to_have_text('dev@linux.example')
    expect(button('执行环境')).to_contain_text('dev@linux.example')
    draft().fill('核对远端文件')
    button('发送').click()
    p.wait_for_function("calls.some(c=>c.send)")
    sent=calls('send')[-1]
    assert sent['conversationId']=='c1' and sent['executionTarget']==dict(kind='ssh',projectId='a',ssh=ssh)
    p.evaluate("setRunning('c1',true)")
    expect(button('执行环境')).to_be_disabled()
    choose_project('远端新项目')
    header('远端新项目 / 新对话')
    expect(l('.remote-address')).to_have_text('dev@linux.example')
    draft().fill('检查空目录')
    expect(button('执行环境')).to_contain_text('选择环境')
    expect(button('发送')).to_be_disabled()
    p.evaluate("streamThought('c1','报表后台执行','后台内容')")
    expect(l('.start-heading')).to_be_visible()
    expect(draft()).to_have_value('检查空目录')
    button('执行环境').click()
    text('远端模式 · dev@linux.example:22 /srv/report').click()
    button('发送').click()
    p.wait_for_function("calls.filter(c=>c.send).length===2")
    sent=calls('send')[-1]
    assert sent['conversationId']=='z1' and sent['executionTarget']==dict(kind='ssh',projectId='b',ssh=ssh)
    assert members('b')==['z1'] and not calls('abort')
    p.evaluate("finishRun('z1')")
    choose_project('双环境')
    expect(button('执行环境')).to_be_disabled()
    expect(button('执行环境')).to_contain_text('dev@linux.example')
    p.evaluate("()=>{setRunning('c1',false);finishRun('c1')}")
    expect(button('执行环境')).to_be_enabled()
    return '双环境恢复会话原 SSH，远端空项目先选环境，首发归属新项目，原任务在后台继续并能切回'


@case('W50')
def create_remove_and_move():
    project_set(dict(id='a',name='年报',path='/work/year',ids=['c1']))
    select_chat(0)
    draft().fill('原会话')
    button('新建项目').click()
    p.get_by_placeholder('例如，季度报告').fill('合同')
    p.get_by_placeholder('粘贴本机文件夹路径').fill('/work/law')
    l('.ant-modal-footer .ant-btn-primary').click()
    header('合同 / 新对话')
    expect(draft()).to_have_value('')
    assert not calls('created')
    expect(l('.ant-modal')).to_have_count(0)
    draft().fill('待拟合同')
    expect(button('发送')).to_be_enabled()
    button('新建对话').click()
    expect(draft()).to_have_value('待拟合同')
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.conversation-open')).to_have_count(1)
    expect(l('.conversation-open')).to_have_attribute('aria-current','page')
    l('.row-menu').click()
    text('删除对话').click()
    l('.ant-modal-confirm .ant-btn-primary').click()
    expect(l('.history-empty')).to_have_text('此项目暂无对话')
    expect(draft()).to_have_value('')
    header('合同 / 新对话')
    assert not p.evaluate("JSON.parse(localStorage.getItem('delepi.workspace.projects.v1')).find(p=>p.name==='合同').ids.length")
    choose_project('年报')
    p.get_by_role('tab',name='历史对话').click()
    l('.row-menu').click()
    text('归入项目').hover()
    l('.ant-dropdown-menu-item:visible').get_by_text('移出项目',exact=True).click()
    header('项目周报格式调整')
    expect(l('.project-filter')).to_contain_text('未归类')
    expect(l('.conversation-open[aria-current=page]')).to_contain_text('项目周报格式调整')
    choose_project('年报')
    header('年报 / 新对话')
    expect(l('.start-heading')).to_be_visible()
    assert not members('a') and calls('created')==['z1']
    choose_project('全部项目')
    l('.conversation-open').filter(has_text='排查 Linux 构建报错').click()
    expect(draft()).to_have_value('原会话')
    return '从已有对话新建项目、显式建对话、删除最后一条、移动活跃会话后切回空项目，原草稿仍可恢复'


@case('W51')
def slow_create():
    project_set(dict(id='a',name='年报',path='/work/year',ids=[]),
                dict(id='b',name='投标',path='/work/bid',ids=[]))
    choose_project('年报')
    defer_request('conversations.create')
    p.evaluate("""()=>{
        const api=electronAPI.conversations, create=api.create
        api.create=(...args)=>{window.creating=true;return create(...args)}
    }""")
    draft().fill('年报附件')
    transfer_files('drop',['说明.txt'])
    p.wait_for_function('window.creating')
    choose_project('投标')
    draft().fill('投标草稿')
    p.evaluate('releaseRequest()')
    p.wait_for_function("calls.some(c=>c.created==='z1')")
    header('投标 / 新对话')
    expect(draft()).to_have_value('投标草稿')
    assert members('a')==['z1'] and not members('b') and not calls('uploaded')
    expect(l('.file-chip')).to_have_count(0)
    choose_project('年报')
    expect(l('.remote-root')).to_contain_text('/work/year')
    p.get_by_role('tab',name='历史对话').click()
    expect(l('.conversation-open')).to_have_attribute('aria-current','page')
    expect(draft()).to_have_value('年报附件')
    return '两空项目间切换，原附件的慢创建只归原项目，未抢占新项目或跨项目上传'


@case('W52')
def delayed_restore():
    p.evaluate("""localStorage.setItem('delepi.workspace.projects.v1',JSON.stringify([
        {id:'a',name:'空项目',path:'/work/empty',ids:[]}
    ]))""")
    # 首次加载就挂起恢复请求，列表返回后用户已经可以选项目。
    p.evaluate("sessionStorage.setItem('holdRestore','true')")
    p.reload()
    p.wait_for_function("!!window.restoreOld")
    choose_project('空项目')
    expect(draft()).to_be_focused()
    p.keyboard.type('new project')
    p.evaluate("restoreOld()")
    p.wait_for_timeout(250)
    header('空项目 / 新对话')
    expect(draft()).to_have_value('new project')
    assert 'c0' not in calls('load')
    return '启动时旧会话恢复请求晚到，空项目保留输入焦点和草稿，未加载旧对话'


@case('W53')
def all_empty():
    # 所有历史均为空，含未归类；模型预检迟到不能在新项目打开选择框。
    p.evaluate("sessionStorage.setItem('emptyHistory','true')")
    project_set(dict(id='a',name='年报',path='/work/year',ids=[]))
    expect(l('.history-empty')).to_have_text('暂无历史对话')
    choose_project('年报')
    p.evaluate("""()=>{
        electronAPI.conversations.createPrecheck=()=>new Promise(resolve=>{
            window.resolveCheck=()=>resolve({needsProfileSelection:true,profiles:[]})
        })
    }""")
    draft().fill('年报草稿')
    button('发送').click()
    p.wait_for_function("!!window.resolveCheck")
    choose_project('未归类')
    expect(l('.history-empty')).to_have_text('暂无历史对话')
    header('新对话')
    expect(draft()).to_have_value('')
    p.evaluate('resolveCheck()')
    p.wait_for_timeout(250)
    expect(l('.ant-drawer:visible,.ant-modal:visible,.ant-message-notice')).to_have_count(0)
    draft().fill('未归类的草稿')
    choose_project('年报')
    expect(draft()).to_have_value('年报草稿')
    assert not calls('created') and not calls('send')
    return '历史全空、未归类为空时直接到输入页，过期模型预检不弹出设置、不发送、不创建'


@case('W54')
def late_readiness():
    project_set(dict(id='a',name='年报',path='/work/year',ids=['c1','c3']),
                dict(id='b',name='投标',path='/work/bid',ids=[]))
    p.evaluate("setRunning('c3',false,new Date().toISOString())")
    choose_project('年报')
    expect(l('.timeline-scroll')).to_contain_text('原稿.docx')
    expect(l('.model-switch')).to_contain_text('通用方案')
    p.evaluate("""()=>{
        const read=electronAPI.config.getConversationReadiness
        electronAPI.config.getConversationReadiness=params=>{
            if(params?.conversationId!=='c3')return read(params)
            return new Promise(resolve=>{window.ready=()=>resolve(read(params))})
        }
    }""")
    draft().fill('年报确认')
    button('发送').click()
    p.wait_for_function("!!window.ready")
    choose_project('投标')
    draft().fill('继续写投标资料')
    p.evaluate('ready()')
    p.wait_for_function("calls.some(c=>c.send)")
    sent=calls('send')[-1]
    assert sent['message']=='年报确认' and sent['conversationId']=='c3'
    assert sent['executionTarget']==dict(kind='local',projectDirectory='/work/year')
    header('投标 / 新对话')
    expect(draft()).to_have_value('继续写投标资料')
    expect(l('.start-heading')).to_be_visible()
    p.evaluate("finishRun('c3')")
    choose_project('年报')
    expect(draft()).to_have_value('')
    return '列表顺序未变时按更新时间选中 c3；发送前检查晚到，仍投递给原对话，新草稿未被清空'


@case('W55')
def project_old_path():
    project_set(dict(id='a',name='旧项目',path='',ids=['c3']),
                dict(id='b',name='工作底稿',path='/work/notes',ids=['c5']))
    choose_project('旧项目')
    expect(l('.ant-modal')).to_be_visible()
    l('.ant-modal-footer .ant-btn-default').click()
    expect(l('.ant-modal')).to_have_count(0)
    header('旧项目 / 项目周报格式调整')
    expect(l('.timeline-scroll')).to_contain_text('原稿.docx')
    draft().fill('补齐路径后发送')
    expect(button('发送')).to_be_disabled()
    choose_project('工作底稿')
    header('工作底稿 / 梳理项目目录')
    expect(l('.start-heading')).to_be_visible()
    expect(draft()).to_have_value('')
    draft().fill('给已有但无消息的会话发送')
    button('发送').click()
    p.wait_for_function("calls.some(c=>c.send)")
    assert calls('send')[-1]['conversationId']=='c5' and not calls('created')
    assert calls('send')[-1]['executionTarget']==dict(kind='local',projectDirectory='/work/notes')
    return '旧项目缺目录时仍可读、禁发，已有空对话仍使用原 ID，避免重复建记录'


@case('W56')
def prepare_attachment_while_switching():
    project_set(dict(id='a',name='年报',path='/work/year',ids=['c1']),
                dict(id='b',name='投标',path='/work/bid',ids=['c3']))
    choose_project('年报')
    expect(l('.timeline-scroll')).to_contain_text('检查格式与标题层级')
    p.evaluate("""()=>{
        const read=Blob.prototype.arrayBuffer
        Blob.prototype.arrayBuffer=function(){
            Blob.prototype.arrayBuffer=read
            return new Promise(resolve=>{window.releaseFile=()=>resolve(read.call(this))})
        }
    }""")
    transfer_files('paste',['说明.txt'])
    p.wait_for_function('!!window.releaseFile')
    choose_project('投标')
    draft().fill('新项目')
    p.evaluate('releaseFile()')
    expect(text('会话已切换，附件未添加')).to_be_visible()
    expect(l('.compose-box .file-chip')).to_have_count(0)
    expect(l('.timeline-scroll .file-chip')).to_have_count(4)
    expect(draft()).to_have_value('新项目')
    assert not calls('uploaded') and not calls('created')
    return '粘贴后文件类型识别期间切项目，未把上个项目的文件上传到新对话'


@case('W57')
def background_task_clock():
    # 任务开始、结束均早于第一次查看。冻结浏览器读数，避免断言依赖运行速度。
    p.evaluate("""()=>{
        const now=Date.now()
        Date.now=()=>now
        window.clockAt=seconds=>new Date(now+seconds*1000).toISOString()
        testSignal('running','running','整理材料',{createdAt:clockAt(-123)})
        testSignal('done','completed','校对合同',{createdAt:clockAt(-300),finishedAt:clockAt(-210)})
    }""")
    select_chat(2)
    panel('任务')
    def check(name,duration):
        for selector in ['.chat-delegate-card','.task-row']:
            expect(l(selector).filter(has_text=name).locator('.task-time')).to_have_text('执行了'+duration)
    check('整理材料','2分3秒')
    check('校对合同','1分30秒')
    p.evaluate("testSignal('running','completed','整理材料',{finishedAt:clockAt(-3)})")
    check('整理材料','2分0秒')
    select_chat(0)
    select_chat(2)
    panel('任务')
    check('整理材料','2分0秒')
    return '任务卡与任务列表均按原始时间计时，后台完成与切回后耗时正确'


@case('W58')
def quote_project_path():
    ssh=dict(host='linux.example',port=22,username='dev',directory='/srv/report')
    p.evaluate("localStorage.setItem('delepi.execution.v1.c1',JSON.stringify(['a','linux.example',22,'dev','/srv/report']))")
    project_set(dict(id='a',name='年报',path='',ssh=ssh,ids=['c1']))
    choose_project('年报')
    paths=[]
    for label,path in [('引用项目目录','/srv/report'),('引用目录 src','/srv/report/src'),('引用文件 README.md','/srv/report/README.md')]:
        action=l('.remote-panel').get_by_role('button',name=label,exact=True)
        action.locator('..').hover()
        expect(action.locator('.anticon-plus')).to_have_count(0)
        expect(action.locator('svg[aria-hidden=true]')).to_be_visible()
        action.click()
        paths.append(path)
        expect(draft()).to_have_value('\n'.join(paths))
    l('.remote-file').filter(has_text='README.md').hover()
    l('.workspace-sidebar').screenshot(path=root/'path-quote.png')
    return '根目录、子目录和文件共用引号图标，依次将三条路径写入草稿'


@case('W59')
def preview_draft():
    project_set(dict(id='a',name='年报',path='/work',ids=['c1']))
    p.evaluate("""() => {
        electronAPI.projectFiles.list=async f=>({directory:f.path,
          entries:['报告.md','首页.HTML','预算.json'].map(name=>({name,type:'file'}))})
        window.edited={'/work/首页.HTML':{text:'<style>h1{color:#1258bc}</style><h1>加载中</h1><noscript>浏览器已禁用脚本</noscript><button onclick="this.textContent=42">计算</button><script>document.querySelector("h1").textContent="年度报告"</script>'}}
    }""")
    choose_project('年报')
    files=l('.remote-list')
    menu=l('.ant-dropdown-menu-item:visible')
    files.get_by_text('预算.json').click(button='right')
    expect(menu.filter(has_text='版本记录')).to_be_visible()
    expect(menu.filter(has_text='预览')).to_have_count(0)
    l('.remote-root').click()
    files.get_by_text('报告.md').click(button='right')
    menu.filter(has_text='预览').click()
    frame=p.frame_locator('iframe[title="文件预览"]:visible')
    expect(frame.locator('h1')).to_have_text('本月计划')
    expect(l('iframe[title="文件预览"]:visible')).to_have_attribute('sandbox','allow-scripts')
    button('返回编辑').click()
    code=l('.cm-content:visible')
    code.press('Control+End')
    p.keyboard.insert_text('\n\n## 收支明细\n\n| 项目 | 金额 |\n|---|---:|\n| 差旅 | 1,200 |\n\n> 金额单位为元'
        '\n\n<output>加载中</output>\n\n<script>document.querySelector("output").textContent="已计算"</script>'
        '\n\n```html\n<script>document.body.remove()</script>\n```')
    files.get_by_text('首页.HTML').click()
    l('.editor-tab .editor-preview-toggle').click()
    expect(frame.locator('h1')).to_have_css('color','rgb(18, 88, 188)')
    expect(l('iframe[title="文件预览"]:visible')).to_have_attribute('sandbox','allow-scripts')
    expect(frame.locator('h1')).to_have_text('年度报告')
    expect(frame.locator('noscript')).not_to_be_visible()
    frame.locator('button').click()
    expect(frame.locator('button')).to_have_text('42')
    p.get_by_role('tab',name='报告.md').click(button='right')
    menu.filter(has_text='预览').click()
    expect(frame.locator('td').last).to_have_text('1,200')
    expect(frame.locator('output')).to_have_text('已计算')
    expect(frame.locator('pre code').last).to_contain_text('document.body.remove()')
    expect(l('.editor-tab[data-dirty=true]')).to_have_count(1)
    shot('markdown-preview')
    files.get_by_text('报告.md').click()
    code.press('Control+z')
    expect(code).not_to_contain_text('收支明细')
    p.get_by_role('tab',name='首页.HTML').click()
    expect(frame.locator('h1')).to_have_text('年度报告')
    assert len(calls('readText'))==2 and not calls('savedText')
    return 'HTML 与 Markdown 脚本可用，代码块仅展示，草稿与撤销保留'


@case('W60')
def preview_remote():
    ssh=dict(host='linux.example',port=22,username='dev',directory='/srv/report')
    project_set(dict(id='a',name='远端报告',path='',ssh=ssh,ids=['c1']))
    choose_project('远端报告')
    button('README.md的文件操作').click()
    l('.ant-dropdown-menu-item:visible').filter(has_text='预览').click()
    expect(p.frame_locator('iframe[title="文件预览"]').locator('h1')).to_have_text('本月计划')
    button('返回编辑').click()
    expect(l('.cm-content')).to_contain_text('# 本月计划')
    assert [f['kind'] for f in calls('readText')]==['ssh']
    return '远端文件从更多菜单直接预览，返回源码无重复读取'


@case('W61')
def screen_lock():
    p.evaluate('lockForTest()')
    expect(l('dialog.screen-lock')).to_have_count(0)
    draft().fill('保留草稿')
    text('设置').click()
    p.get_by_role('tab',name='其他设置').click()
    button('设置口令').click()
    p.get_by_placeholder('新口令',exact=True).fill('demo')
    p.get_by_placeholder('再次输入新口令').fill('wrong')
    p.keyboard.press('Enter')
    expect(text('两次输入的口令不一致')).to_be_visible()
    p.get_by_placeholder('再次输入新口令').fill('demo')
    p.keyboard.press('Enter')
    expect(button('修改口令')).to_be_visible()
    p.evaluate('lockForTest()')
    field=p.get_by_placeholder('输入锁屏口令')
    expect(field).to_be_focused()
    p.keyboard.press('Escape')
    expect(field).to_be_visible()
    field.fill('wrong')
    field.press('Enter')
    expect(text('口令不正确，请重试')).to_be_visible()
    field.fill('demo')
    field.press('Enter')
    expect(field).to_have_count(0)
    expect(draft()).to_have_value('保留草稿')
    p.evaluate('lockForTest()')
    p.reload()
    expect(field).to_be_visible()
    expect(draft()).to_have_count(0)
    field.fill('demo')
    field.press('Enter')
    expect(draft()).to_be_visible()
    p.reload()
    expect(draft()).to_be_visible()
    expect(field).to_have_count(0)
    return '未配置不锁，设置与错误提示，锁定保留草稿，锁住重启需口令，解锁重启直达工作区'


@case('W62')
def project_save_as():
    ssh=dict(host='linux.example',port=22,username='dev',directory='/srv/report')
    project_set(dict(id='a',name='月报',path='/work',ids=['c1']),
                dict(id='b',name='远端月报',path='',ssh=ssh,ids=['c2']))
    choose_project('月报')
    menu=l('.ant-dropdown-menu-item:visible').filter(has_text='另存为')
    l('.remote-list').get_by_text('月报.xlsx').click(button='right')
    menu.click()
    assert calls('saveAs')==[dict(target='/work',relative='月报.xlsx')]
    expect(l('.ant-message-notice')).to_have_count(0)
    choose_project('远端月报')
    button('docs的文件操作').click()
    expect(l('.ant-dropdown-menu-item:visible').filter(has_text='新建文件夹')).to_be_visible()
    expect(menu).to_have_count(0)
    l('.remote-root').click()
    l('.remote-list').get_by_text('docs',exact=True).click()
    p.evaluate("window.saveAsResult={path:'D:/使用说明.docx'}")
    button('使用说明.docx的文件操作').click()
    menu.click()
    expect(text('已保存到本机')).to_be_visible()
    saved=calls('saveAs')[-1]
    assert saved['relative']=='docs/使用说明.docx' and saved['target']['host']==ssh['host']
    assert not calls('officeCopy') and not calls('savedText')
    return '本机另存取消，目录不提供另存，远端子目录文件另存到本机'


if __name__ == '__main__':
    blobs = {'月报.xlsx':workbook(), '原稿.docx':docx(), '预览.pdf':pdf(), 'test.py':b'print("before")\n'}
    setup = (base / 'workspace-fixture.js').read_text(encoding='utf-8') + '\nwindow.blobs=' + json.dumps({
        k:base64.b64encode(v).decode() for k,v in blobs.items()
    })
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv('CHROMIUM_CHANNEL','chrome'), headless=True,
                                     args=['--allow-file-access-from-files'])
        result_file = root / ('results-selected.json' if sys.argv[1:] else 'results.json')
        for name, fn in cases:
            if len(sys.argv)>1 and name not in sys.argv[1:]:
                continue
            errors.clear()
            ctx=browser.new_context(viewport={'width':1366,'height':820},locale='zh-CN',
                                    permissions=['clipboard-read','clipboard-write'])
            p=ctx.new_page()
            p.set_default_timeout(7200)
            l=p.locator
            p.on('pageerror',lambda e:errors.append(str(e)[:140]))
            p.route('http**/*',lambda r:r.abort())
            p.add_init_script('if (window === window.top) {\n' + setup + '\n}')
            try:
                p.goto(ui.as_uri())
                draft().wait_for()
                info=fn()
                assert not errors, errors
                results.append((name,'通过',info or '符合断言'))
            except Exception as e:
                traceback.print_exc(limit=3)
                results.append((name,'未通过',str(errors or e or traceback.format_exc()[-240:])[:320]))
                print('failed',name,results[-1],flush=True)
                try:
                    shot(name+'-error')
                except Exception:
                    pass
            print(*results[-1],flush=True)
            ctx.close()
            result_file.write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        browser.close()
    if not results or any(r[1]!='通过' for r in results):
        sys.exit(1)
