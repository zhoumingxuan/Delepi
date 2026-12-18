import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, Spin, type InputRef } from 'antd';
import { DownOutlined, SearchOutlined, UpOutlined } from '@ant-design/icons';
import { unzipSync, strFromU8 } from 'fflate';

type WordBlock = string | string[][];

export function readWord(buffer: ArrayBuffer): WordBlock[] {
  const entry = unzipSync(new Uint8Array(buffer), {
    filter: f => f.name === 'word/document.xml' && f.originalSize < 8 * 1024 * 1024,
  })['word/document.xml'];
  if (!entry) throw Error();
  const xml = new DOMParser().parseFromString(strFromU8(entry), 'application/xml');
  const body = xml.getElementsByTagNameNS('*', 'body')[0];
  if (!body || xml.querySelector('parsererror')) throw Error();
  const text = (node: Element) => Array.from(node.getElementsByTagNameNS('*', 't'), t => t.textContent).join('');
  return [...body.children].map(block => block.localName !== 'tbl' ? text(block) :
    [...block.children].filter(el => el.localName === 'tr').map(row =>
      [...row.children].filter(el => el.localName === 'tc').map(cell =>
        [...cell.children].map(text).join('\n'))));
}

function PlainWord({ blocks }: { blocks: WordBlock[] }) {
  const input = useRef<InputRef>(null);
  const article = useRef<HTMLElement>(null);
  const [term, setTerm] = useState('');
  const [current, setCurrent] = useState(0);
  const { count, more, content } = useMemo(() => {
    const query = term.trim();
    let count = 0;
    let more = false;
    function highlight(text: string) {
      if (!query || more) return text;
      const parts = [];
      let start = 0;
      for (let i = text.indexOf(query); i >= 0; i = text.indexOf(query, start)) {
        // 高频单字也要保留全文，限制额外创建的高亮节点。
        if (count >= 1000) { more = true; break; }
        parts.push(text.slice(start, i), <mark key={i} data-hit={count++}>{query}</mark>);
        start = i + query.length;
      }
      if (!start) return text;
      parts.push(text.slice(start));
      return parts;
    }
    const content = blocks.map((block, i) => typeof block === 'string' ? <p key={i}>{highlight(block)}</p> :
      <table key={i}><tbody>{block.map((row, j) => <tr key={j}>
        {row.map((cell, k) => <td key={k}>{highlight(cell)}</td>)}
      </tr>)}</tbody></table>);
    return { content, count, more };
  }, [blocks, term]);

  useEffect(() => {
    const find = (e: KeyboardEvent) => {
      if ((!e.metaKey && !e.ctrlKey) || e.key.toLowerCase() !== 'f' || e.isComposing) return;
      e.preventDefault();
      input.current?.focus({ cursor: 'all' });
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);
  useEffect(() => {
    const hit = article.current?.querySelector('mark[data-hit="' + current + '"]');
    hit?.classList.add('active-hit');
    hit?.scrollIntoView({ block: 'center', inline: 'nearest' });
    return () => hit?.classList.remove('active-hit');
  }, [current, content]);
  const step = (by: number) => count && setCurrent(i => (i + by + count) % count);
  return <>
    <div className="preview-actions word-find">
      <small>正文与表格 · 排版以原件为准</small>
      <Input ref={input} allowClear prefix={<SearchOutlined />} placeholder="查找原文" value={term}
        onChange={e => { setTerm(e.target.value); setCurrent(0); }}
        onPressEnter={e => { if (!e.nativeEvent.isComposing) step(e.shiftKey ? -1 : 1); }} />
      {term.trim() && <><span aria-live="polite">{count ? (current + 1) + ' / ' + count + (more ? '+' : '') : '未找到'}</span>
        <Button type="text" icon={<UpOutlined />} aria-label="上一个匹配" disabled={count < 2} onClick={() => step(-1)} />
        <Button type="text" icon={<DownOutlined />} aria-label="下一个匹配" disabled={count < 2} onClick={() => step(1)} />
      </>}
    </div>
    <article ref={article} data-quotable>{content}</article>
  </>;
}

const pageHost = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
  'content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; font-src data: blob:">' +
  '<style>body{margin:0;background:#edf1f7} .docx-wrapper{background:transparent!important;padding:14px!important}' +
  'section.docx{box-shadow:0 2px 9px #1a38531f!important} ::highlight(found){background:#ffe897}' +
  '::highlight(current){background:#ffbc53}</style><body></body>';

function findInPages(doc: Document, query: string) {
  const ranges: Range[] = [];
  if (!query) return ranges;
  for (const paragraph of doc.querySelectorAll('p')) {
    const content = paragraph.textContent ?? '';
    let index = content.indexOf(query);
    if (index < 0) continue;
    const walker = doc.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    let offset = 0;
    let range = doc.createRange();
    for (let node = walker.nextNode(); node && index >= 0; node = walker.nextNode()) {
      const end = offset + (node.textContent?.length ?? 0);
      while (index >= 0 && index < end) {
        if (index >= offset) range.setStart(node, index - offset);
        if (index + query.length > end) break;
        range.setEnd(node, index + query.length - offset);
        ranges.push(range);
        if (ranges.length > 1000) return ranges;
        index = content.indexOf(query, index + query.length);
        range = doc.createRange();
      }
      offset = end;
    }
  }
  return ranges;
}

export function WordPreview({ data }: { data: ArrayBuffer }) {
  const input = useRef<InputRef>(null);
  const [doc, setDoc] = useState<Document>();
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [term, setTerm] = useState('');
  const [current, setCurrent] = useState(0);

  useEffect(() => {
    if (!doc) return;
    let active = true;
    const observer = new ResizeObserver(() => {
      const wrapper = doc.querySelector<HTMLElement>('.docx-wrapper');
      if (!wrapper) return;
      const width = Math.max(...Array.from(wrapper.children, child => (child as HTMLElement).offsetWidth));
      wrapper.style.zoom = String(Math.min(1, doc.documentElement.clientWidth / (width + 32)));
    });
    async function render(target: Document) {
      let size = 0;
      unzipSync(new Uint8Array(data), { filter: entry => {
        size += entry.originalSize;
        if (size > 80 * 1024 * 1024) throw Error();
        return false;
      } });
      const { parseAsync, renderDocument } = await import('docx-preview');
      const options = { renderAltChunks: false, useBase64URL: true, ignoreLastRenderedPageBreak: false };
      const nodes = await renderDocument(await parseAsync(data, options), options);
      if (!active) return;
      target.body.replaceChildren(...nodes);
      target.querySelectorAll('a').forEach(a => a.removeAttribute('href'));
      if (!target.querySelector('section.docx')) throw Error();
      observer.observe(target.documentElement);
      setReady(true);
    }
    void render(doc).catch(() => { if (active) setFailed(true); });
    return () => { active = false; observer.disconnect(); };
  }, [doc, data]);
  useEffect(() => {
    if (!doc || failed) return;
    const find = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.isComposing) {
        e.preventDefault();
        input.current?.focus({ cursor: 'all' });
      }
    };
    const selection = () => document.dispatchEvent(new Event('selectionchange'));
    window.addEventListener('keydown', find);
    doc.addEventListener('keydown', find);
    doc.addEventListener('selectionchange', selection);
    return () => {
      window.removeEventListener('keydown', find);
      doc.removeEventListener('keydown', find);
      doc.removeEventListener('selectionchange', selection);
    };
  }, [doc, failed]);
  const hits = useMemo(() => doc && ready ? findInPages(doc, term.trim()) : [], [doc, ready, term]);
  const count = Math.min(1000, hits.length);
  const step = (by: number) => count && setCurrent(i => (i + by + count) % count);
  useEffect(() => {
    const win = doc?.defaultView;
    if (!win || !ready || !win.CSS.highlights) return;
    win.CSS.highlights.set('found', new win.Highlight(...hits));
    const hit = hits[current];
    win.CSS.highlights.set('current', new win.Highlight(...(hit ? [hit] : [])));
    if (hit) win.scrollBy(0, hit.getBoundingClientRect().top - win.innerHeight / 2);
  }, [doc, ready, current, hits]);
  if (failed) {
    try { return <PlainWord blocks={readWord(data)} />; }
    catch { return <Alert type="warning" title="预览不可用，请打开原文件查看" />; }
  }
  return <>
    <div className="preview-actions word-find">
      <small>{ready ? '页面预览 · 分页以原件为准' : <Spin size="small" />}</small>
      <Input ref={input} allowClear prefix={<SearchOutlined />} placeholder="查找原文" value={term}
        onChange={e => { setTerm(e.target.value); setCurrent(0); }}
        onPressEnter={e => { if (!e.nativeEvent.isComposing) step(e.shiftKey ? -1 : 1); }} />
      {term.trim() && <><span aria-live="polite">{count ? (current + 1) + ' / ' + count + (hits.length > count ? '+' : '') : '未找到'}</span>
        <Button type="text" icon={<UpOutlined />} aria-label="上一个匹配" disabled={count < 2} onClick={() => step(-1)} />
        <Button type="text" icon={<DownOutlined />} aria-label="下一个匹配" disabled={count < 2} onClick={() => step(1)} />
      </>}
    </div>
    <iframe className="word-pages" title="Word 页面" sandbox="allow-same-origin" srcDoc={pageHost}
      onLoad={event => setDoc(event.currentTarget.contentDocument ?? undefined)} />
  </>;
}
