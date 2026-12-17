"""Exercise the real editor in Chromium without touching Electron, user files, or SSH."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
HARNESS = """
import {createRoot} from 'react-dom/client'
import {App} from 'antd'
import TextEditor from './src/renderer/components/TextEditor'
const root = createRoot(document.getElementById('root'))
let revision = 0
window.openEditor = ({name, text, readOnly, remote, docked}) => {
  window.writes = []
  window.electronAPI = {projectFiles: {
    readText: async () => ({text, version: 'test', readOnly}),
    saveText: async (file, draft) => { writes.push({file, draft}); return {version:'saved'} },
  }}
  const file = {name, target: '/work/'+name}
  if (remote) file.remote = {kind:'ssh', relative:name, target:{host:'example', username:'demo', port:22}}
  root.render(<App><TextEditor key={++revision} file={file} guard={{current:null}} wide docked={docked}
    onClose={() => root.render(null)} onToggle={() => {}} /></App>)
}
"""


def build(folder):
    entry = json.dumps(HARNESS)
    subprocess.run(['node', '--input-type=module', '-e', """
        import {build} from 'esbuild'
        await build({stdin:{contents:""" + entry + """,resolveDir:process.cwd(),loader:'tsx'},
          jsx:'automatic', bundle:true, outfile:process.argv[1], define:{'process.env.NODE_ENV':'"production"'}})
    """, str(folder/'editor.js')], cwd=ROOT, check=True)
    page = folder/'index.html'
    page.write_text('<meta charset="utf-8"><link rel="stylesheet" href="editor.css">'
                    '<style>body{margin:0}.ant-app{display:flex;justify-content:end;height:100vh}</style>'
                    '<div id="root"></div><script src="editor.js"></script>', encoding='utf8')
    return page.as_uri()


# Extension, initial content before the caret, keystrokes, expected option
languages = [
    ('sql', '', 'sel', 'SELECT'), ('js', '', 'cons', 'const'),
    ('mjs', 'console', '.', 'log'), ('cjs', 'process.', 'en', 'env'),
    ('ts', 'let total: ', 'str', 'string'), ('tsx', '', 'useSta', 'useState'),
    ('jsx', 'const x = <button ', 'cla', 'className'), ('jsx', '<', 'di', 'div'),
    ('vue', '<template><section ', 'v-i', 'v-if'), ('vue', '<script setup>', 'comp', 'computed'),
    ('vue', '<script setup lang="ts">\nconst title: ', 'str', 'string'),
    ('tsx', 'import {useState} from "react"\n', 'useSta', 'useState'),
    ('tsx', 'const x = <button onClick={() => console.', 'lo', 'log'),
    ('html', '<', 'but', 'button'), ('html', '<script>console.', 'lo', 'log'),
    ('css', '.note { ', 'col', 'color'), ('py', '', 'pri', 'print'), ('py', 'os.path.', 'jo', 'join'),
    ('go', 'fmt.', 'Pri', 'Println'), ('go', '', 'app', 'append'),
    ('c', '', 'pri', 'printf'), ('cpp', 'std::', 'vec', 'vector'), ('hpp', '', 'name', 'namespace'),
    ('java', '', 'pub', 'public'), ('java', 'System.out.', 'pri', 'println'),
    ('java', 'String marker = "/*";\n', 'pub', 'public'),
    ('cs', 'Console.', 'Wri', 'WriteLine'), ('cs', '', 'fore', 'foreach'),
    ('sh', '', 'ech', 'echo'), ('yml', 'paid: ', 'tr', 'true'), ('yaml', '- ', 'fa', 'false'),
    ('json', '{"paid": ', 'tr', 'true'), ('jsonc', '[true, ', 'nu', 'null'),
    ('xml', '<items><invoice/><', 'in', 'invoice'), ('xml', '<root><child></', 'ch', 'child>'),
    ('md', '~~~', 'py', 'python'), ('markdown', chr(96)*3, 'ty', 'typescript'), ('md', '', '~~~', 'python'),
    ('cpp', 'int totalAmount = 0;\n', 'totalA', 'totalAmount'),
    ('ts', 'const totalAmount = 1;\n', 'totalA', 'totalAmount'),
]

silent = [
    ('txt', '', 'cons'), ('md', '报告正文 ', 'pri'), ('js', '// ', 'cons'), ('js', 'item.', 'con'),
    ('py', '# ', 'pri'), ('cpp', '/* ', 'int'), ('cs', '// ', 'pub'), ('sh', '# ', 'ech'),
    ('java', 'String s = "|";', 'pub'), ('js', 'const s = "|";', 'cons'),
    ('java', 'String s = "', 'pub'), ('java', '/* note\n', 'pub'), ('json', '{"value": "Test: ', 'tr'),
    ('json', '{"value": "|"}', 'tr'), ('json', '{"a": 1, ', 'tr'), ('yaml', '# ', 'tr'),
    ('vue', '<template>正文 ', 'comp'), ('c', '', 'namesp'), ('ts', '', 'useSta'),
    ('md', '~~~py\nprint(1)\n', '~~~'), ('md', '~~~py\n', 'pri'),
]


def check(p):
    content = p.locator('.cm-content')
    popup = p.get_by_role('listbox', name='语法提示')
    labels = p.locator('.cm-completionLabel')
    errors = []
    p.on('pageerror', lambda e: errors.append(str(e)))
    p.route('http**/*', lambda r: r.abort())

    def edit(ext, text='', **options):
        before, _, after = text.partition('|')
        p.evaluate('x=>window.openEditor(x)', dict(name='test.'+ext, text=before+after, **options))
        expect(p.locator('.editor-heading strong')).to_have_text('test.'+ext)
        expect(content).to_be_visible()
        if not options.get('readOnly'):
            expect(content).to_be_focused()
            content.press('Control+End')
            for _ in after:
                content.press('ArrowLeft')

    def expect_label(label):
        p.wait_for_function('s=>Array.from(document.querySelectorAll(".cm-completionLabel")).some(n=>n.textContent===s)',
                            arg=label, timeout=5000)
        expect(popup).to_be_visible()

    def quiet():
        p.wait_for_timeout(280)
        expect(popup).to_have_count(0, timeout=500)

    for ext, initial, keys, label in languages:
        edit(ext, initial)
        p.keyboard.type(keys)
        try:
            expect_label(label)
            assert labels.all_text_contents().count(label) == 1
        except Exception as e:
            errors.append((ext, initial, keys, label, labels.all_text_contents(), str(e)[:200]))
    for ext, initial, keys in silent:
        edit(ext, initial)
        p.keyboard.type(keys)
        try:
            quiet()
        except Exception:
            errors.append((ext, initial, keys, 'unexpected', labels.all_text_contents()))
    assert not errors, errors
    print(f'PASS {len(languages)} language contexts, {len(silent)} silent contexts', flush=True)

    edit('ts')
    ime = p.context.new_cdp_session(p)
    ime.send('Input.imeSetComposition', dict(text='con', selectionStart=3, selectionEnd=3))
    quiet()
    ime.send('Input.insertText', dict(text='从'))
    quiet()
    expect(content).to_have_text('从')
    p.keyboard.type(' cons')
    expect_label('const')
    ime.detach()

    edit('ts', 'console.', remote=True)
    p.keyboard.type('lo')
    expect_label('log')
    p.keyboard.press('Escape')
    quiet()
    expect(content).to_be_focused()
    p.keyboard.press('Alt+/')
    expect_label('log')
    p.wait_for_timeout(100)
    p.keyboard.press('Tab')
    expect(content).to_have_text('console.log')
    p.keyboard.press('Control+s')
    p.wait_for_function('writes.length===1')
    assert p.evaluate('writes[0].file.kind') == 'ssh'
    assert p.evaluate('writes[0].draft.text') == 'console.log'
    p.keyboard.press('Control+z')
    expect(content).to_have_text('console.lo')
    p.keyboard.press('Control+y')
    expect(content).to_have_text('console.log')

    edit('py')
    p.keyboard.press('Tab')
    assert content.inner_text() == '  '
    p.keyboard.type('pri')
    expect_label('print')
    p.wait_for_timeout(100)
    p.keyboard.press('Enter')
    assert content.inner_text() == '  print'
    p.keyboard.press('Control+s')
    p.wait_for_function('writes.length===1')
    assert p.evaluate('writes[0].file.kind') == 'local'

    edit('java', 'pub', readOnly='只读文件')
    expect(content).to_have_attribute('contenteditable', 'false')
    content.click()
    p.keyboard.press('Control+Space')
    quiet()
    assert not p.evaluate('writes.length')
    edit('cpp', 'int largeNumber = 8;\n'*7500)
    p.keyboard.type('larg')
    expect_label('largeNumber')
    edit('txt')
    p.keyboard.press('Control+Space')
    quiet()
    edit('js', 'console.')
    p.keyboard.press('Control+Space')
    expect_label('log')
    p.wait_for_timeout(100)
    selected = popup.locator('[aria-selected=true] .cm-completionLabel')
    first = selected.inner_text()
    assert first == 'log'
    p.keyboard.press('ArrowDown')
    assert first != selected.inner_text()
    p.keyboard.press('ArrowUp')
    assert first == selected.inner_text()
    popup.get_by_text('warn', exact=True).click()
    expect(content).to_have_text('console.warn')

    for width, height, docked in [(1366, 820, False), (1040, 620, True), (720, 520, False)]:
        p.set_viewport_size(dict(width=width, height=height))
        edit('ts', '\n'*50+' '*175+'console', docked=docked)
        p.keyboard.type('.')
        expect_label('log')
        p.wait_for_timeout(120)
        area = p.locator('.editor-body').bounding_box()
        box = p.locator('.cm-tooltip-autocomplete').bounding_box()
        for axis, size in [('x', 'width'), ('y', 'height')]:
            assert area[axis] <= box[axis] and box[axis]+box[size] <= area[axis]+area[size]+1, (area, box)
        assert popup.evaluate('el=>el.scrollWidth<=el.clientWidth')
    assert not errors, errors
    print('PASS Chinese IME, keyboard, mouse, undo/redo, local and SSH save, read-only, popup placement')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='delepi-editor-') as temp, sync_playwright() as pw:
        url = build(Path(temp))
        browser = pw.chromium.launch(channel=os.getenv('CHROMIUM_CHANNEL', 'chrome'), headless=True)
        page = browser.new_page(locale='zh-CN')
        page.set_default_timeout(3500)
        page.goto(url)
        check(page)
        browser.close()
