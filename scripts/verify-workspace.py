"""Run against a renderer-only Vite build. No real Electron user data or network calls."""
import base64
import io
import json
import os
import sys
import tempfile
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


def docx():
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as z:
        z.writestr('word/document.xml', '<w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>示例合同</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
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
    p.get_by_placeholder('搜索对话、项目、标签或操作').fill('办公')
    p.keyboard.press('Enter')
    p.wait_for_timeout(240)
    assert calls('load')[-1] == 'c1'
    p.keyboard.press('Control+b')
    expect(l('.workspace-sidebar')).to_be_visible()


@case('W04')
def project():
    button('新建项目').click()
    p.get_by_placeholder('例如，季度报告').fill('财务资料')
    p.get_by_placeholder('粘贴本机文件夹路径').fill('/home/财务资料')
    l('.ant-modal-footer .ant-btn-primary').click()
    button('新建对话').click()
    expect(l('.workspace-title')).to_contain_text('财务资料')
    assert not draft().input_value()
    assert not calls('send')
    assert p.evaluate("JSON.parse(localStorage.getItem('delepi.workspace.projects.v1'))[0].ids[0]") == 'z1'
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
    modal.get_by_placeholder('写明该记忆适用的场景').fill('月度结账')
    text('提交记录').click()
    p.wait_for_timeout(450)
    assert calls('memoryRecord')[-1]['memories'][0]['type']=='审计复核'
    l('.ant-modal-confirm .ant-btn-primary').first.click()
    p.wait_for_timeout(350)
    p.get_by_placeholder('记忆类型（精确匹配）').fill('审计复核')
    p.get_by_placeholder('记忆类型（精确匹配）').press('Enter')
    expect(l('.memory-summary').first).to_contain_text('审计复核')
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
    switch_model('本地开发')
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
    switch_model('本地开发')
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
    field.fill('本地开发')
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
    select_chat(3)
    text('原稿.docx').click()
    expect(l('.file-preview article')).to_contain_text('示例合同')
    expect(l('.file-preview td')).to_have_text('金额')
    p.keyboard.press('Escape')
    expect(l('.file-preview')).to_have_count(0)


@case('W19')
def pdf_page():
    select_chat(3)
    text('预览.pdf').click()
    text('下一页').click()
    expect(l('.file-preview')).to_contain_text('2 / 2')
    expect(button('下一页')).to_be_disabled()
    expect(l('.file-preview canvas')).to_have_attribute('width','360')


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
        shot('patch')
        p.keyboard.press('Escape')
        expect(l('.file-preview')).to_have_count(0)
        panel('文件')
        expect(l('.inspector-file').filter(has_text=patch.name)).to_have_count(1)
        panel('文件')
        text('查看输出').click()
        p.get_by_text('查看变更',exact=True).last.click()
        expect(l('.file-preview .diff-add')).to_have_count(2)
        p.keyboard.press('Escape')
        expect(l('.file-preview')).to_have_count(0)
        p.keyboard.press('Escape')
    expect(l('.diff-add')).to_contain_text('+after')
    expect(l('.diff-remove')).to_contain_text('-before')
    text('test.py').click()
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
    fc.value.set_files({'name':'a.txt','mimeType':'text/plain','buffer':b'hello'})
    expect(button('发送')).to_be_enabled()
    expect(l('.pending-files')).to_contain_text('a.txt')
    select_chat(1)
    expect(l('.pending-files')).to_have_count(0)
    expect(button('发送')).to_be_disabled()


if __name__ == '__main__':
    blobs = {'原稿.docx':docx(), '预览.pdf':pdf(), 'test.py':b'print("before")\n'}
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
                results.append((name,'未通过',str(errors or e)[:320]))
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
