"""Run against a renderer-only Vite build. No real Electron user data or network calls."""
import base64
import io
import json
import os
import re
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
        panel('文件')
        expect(l('.workspace-sidebar')).to_be_hidden() if w == 900 else expect(l('.workspace-sidebar')).to_be_visible()
        panel('文件')


@case('W02')
def editor():
    expect(button('发送')).to_be_disabled()
    draft().fill('保留我的草稿')
    text('Word 文档').click()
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
    p.get_by_placeholder('粘贴本机文件夹路径').fill('/home/dev/reports')
    l('.ant-modal-footer .ant-btn-primary').click()
    button('新建对话').click()
    expect(l('.workspace-title')).to_contain_text('报表开发')
    assert not draft().input_value()
    button('引用项目目录').click()
    expect(draft()).to_have_value('/home/dev/reports')
    expect(l('.insert-project')).to_have_count(0)
    button('浏览项目文件').click()
    expect(l('.remote-address')).to_have_text('本机目录')
    assert calls('localFolder') == ['/home/dev/reports']
    resize_pane('对话导航宽度','.workspace-sidebar',40)
    resize_pane('详情栏宽度','.remote-panel',-42)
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
    button('关闭面板').click()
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
    remote_dir = p.get_by_placeholder('/home/dev/project')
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
    p.mouse.move(3,3)
    shot('remote-tree')
    p.set_viewport_size({'width':900,'height':700})
    expect(button('发送')).to_be_in_viewport(ratio=1)
    assert l('.remote-list').evaluate("e=>e.scrollWidth<=e.clientWidth")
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
    button('重新载入').click()
    expect(code).to_contain_text('继续修改')
    code.press('Control+End')
    p.keyboard.insert_text('保留这段')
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
    panel('文件')
    expect(l('.remote-panel')).to_have_count(0)
    expect(l('.delivery-folder')).to_contain_text('打开交付目录')
    panel('文件')
    p.evaluate('window.holdDirectory=true')
    button('远端目录').click()
    p.wait_for_function('!!window.finishDirectory')
    button('执行环境').click()
    text('本地模式').click()
    p.evaluate("window.holdDirectory=false; window.finishDirectory({directory:'/old',entries:[{type:'file',name:'stale'}]})")
    expect(l('.remote-panel')).to_have_count(0)
    expect(button('远端目录')).to_have_count(0)
    button('浏览项目文件').click()
    l('.ant-dropdown-menu-item').filter(has_text='远端目录').first.click()
    text('src').click()
    text('components').click()
    expect(button('引用文件 Editor.tsx')).to_have_count(0)
    text('Editor.tsx').click()
    expect(l('.cm-content')).to_contain_text('继续修改')
    l('.cm-content').press('Control+End')
    p.keyboard.insert_text('分栏测试')
    button('与对话并排').click()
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
    p.keyboard.press('Escape')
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
    assert calls('send')[-1]['executionTarget']=={'kind':'local'}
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
def files():
    select_chat(0)
    panel('文件')
    expect(l('.inspector-file')).to_have_count(3)
    expect(l('.inspector-file').first).to_contain_text('report v2.docx')
    shot('files')
    button('打开交付目录').click()
    l('.inspector-file').nth(1).locator('button').last.click()
    expect(l('.ant-message')).to_contain_text('无法打开')
    l('.inspector-file').nth(2).locator('button').last.click()
    assert calls('open') == ['output','old/second.docx','old/first.docx']
    shot('files-error')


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
    expect(l('.memory-action').first).to_contain_text('1 条')
    assert '数据按月核对' not in l('body').inner_text()
    l('.memory-action button').first.click()
    text('数据按月核对').wait_for()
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
        panel('文件')
        item=l('.inspector-file').filter(has_text=patch.name)
        expect(item).to_have_count(1)
        item.locator('button').first.click()
        l('.viewer-title').get_by_role('button',name=re.compile(r'^编\s*辑$')).click()
        expect(l('.cm-content')).to_be_visible()
        assert calls('readText')[-1]['kind']=='local' and calls('readText')[-1]['path'].startswith('file:')
        button('关闭编辑器').click()
        panel('文件')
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
    panel('文件')
    expect(l('.inspector-file')).to_have_count(4)
    assert 'not-real' not in l('.workspace-inspector').inner_text()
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
            p.add_init_script(setup)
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
