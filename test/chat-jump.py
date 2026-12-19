"""用实际 ChatArea 和 Ant Bubble.List 验证长对话、历史分页和鼠标热区。"""
from pathlib import Path
import tempfile
import subprocess
from playwright.sync_api import sync_playwright, expect

ENTRY = """
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ChatArea} from './src/renderer/components/ChatArea';
import './src/renderer/styles/globals.css';
import './src/renderer/styles/workspace.css';
function Test(){
  const [shown, show] = useState(false);
  const [count, setCount] = useState(105);
  window.changeCount = setCount;
  const messages = React.useMemo(()=>Array.from({length:count}, (_,i)=>({
    id:'test-'+i, role:'user', content:'消息 '+(i+1)+' · 请检查当前文件的差异。',status:'success'
  })),[count]);
  return <div style={{display:'flex',height:'100vh'}}>
    <ChatArea messages={messages} showScrollToBottom={shown} onShowScrollToBottomChange={show}/>
  </div>
}
createRoot(document.getElementById('root')).render(<Test/>)
"""
with tempfile.TemporaryDirectory() as name, sync_playwright() as pw:
    d = Path(name)
    script = """require('esbuild').buildSync({stdin:{contents:require('fs').readFileSync(0,'utf8'),loader:'tsx',resolveDir:process.cwd()},
bundle:true,define:{'process.env.NODE_ENV':'"production"','import.meta.url':'"file:///test/"'},outfile:process.argv[1],jsx:'automatic',platform:'browser',loader:{'.woff2':'dataurl','.ttf':'empty','.woff':'empty'}})"""
    subprocess.run(['node','-e',script,str(d/'test.js')],input=ENTRY.encode(),check=True)
    (d/'index.html').write_text('<meta charset="utf-8"><link rel="stylesheet" href="test.css"><div id="root"></div><script src="test.js"></script>',encoding='utf-8')
    browser=pw.chromium.launch(headless=True)
    page=browser.new_page(viewport={'width':840,'height':650})
    page.set_default_timeout(10000)
    page.on('pageerror',lambda e: print(str(e)))
    page.goto((d/'index.html').as_uri())
    scroll=page.locator('.timeline-scroll')
    jump=page.get_by_role('button',name='滚动到底部')
    bottom='el=>Math.abs(el.scrollHeight-el.scrollTop-el.clientHeight)<2'
    scroll.wait_for()
    page.wait_for_timeout(1700)
    assert scroll.evaluate(bottom)
    expect(jump).to_have_count(0)
    scroll.hover()
    page.mouse.wheel(0,-920)
    expect(jump).to_have_css('opacity','1')
    page.mouse.move(30,90)
    expect(jump).to_have_css('opacity','0',timeout=5500)
    page.mouse.move(420,608)
    expect(jump).to_have_css('opacity','1')
    page.wait_for_timeout(3200)
    expect(jump).to_have_css('opacity','1')
    jump.click()
    expect(jump).to_have_count(0)
    page.wait_for_timeout(750)
    assert scroll.evaluate(bottom)
    page.get_by_text('较早消息').click()
    expect(page.get_by_text('消息 105 ·',exact=False)).to_have_count(0)
    page.evaluate('changeCount(107)')
    page.set_viewport_size({'width':420,'height':480})
    expect(jump).to_have_css('opacity','1')
    assert abs(jump.bounding_box()['x']+jump.bounding_box()['width']/2-210)<2
    jump.focus()
    page.keyboard.press('Enter')
    page.wait_for_timeout(850)
    expect(page.get_by_text('消息 107 ·',exact=False)).to_have_count(1)
    assert scroll.evaluate(bottom)
    page.evaluate('changeCount(1)')
    expect(jump).to_have_count(0)
    print('PASS initial bottom, scroll, idle, hover, latest, history, resize, keyboard, short list')
    browser.close()
