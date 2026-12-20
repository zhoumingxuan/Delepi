import { editableRuns } from '../lib/word-edit';
import type { WordDraft } from '@shared/project-files';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Input, Spin, type InputRef } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, EditOutlined, SearchOutlined } from '@ant-design/icons';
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

function WordSearch({ input, term, count, more, current, change, step }: {
  input: React.RefObject<InputRef | null>; term: string; count: number; more: boolean; current: number;
  change: (value: string) => void; step: (by: number) => void;
}) {
  return <div className="word-search" role="search" aria-label="在文档中查找">
    <Input ref={input} allowClear prefix={<SearchOutlined />} placeholder="查找原文" aria-label="查找原文" value={term}
      onChange={e => change(e.target.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter' || e.key === 'F3') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
        if (e.key === 'Escape' && term) { e.preventDefault(); e.stopPropagation(); change(''); }
      }} />
    {term.trim() && <>
      <output aria-live="polite" data-empty={!count}>{count ? (current + 1) + ' / ' + count + (more ? '+' : '') : '未找到'}</output>
      <Button type="text" size="small" icon={<ArrowUpOutlined />} title="上一个匹配 (Shift+Enter)" aria-label="上一个匹配"
        disabled={count < 2} onClick={() => step(-1)} />
      <Button type="text" size="small" icon={<ArrowDownOutlined />} title="下一个匹配 (Enter)" aria-label="下一个匹配"
        disabled={count < 2} onClick={() => step(1)} />
    </>}
  </div>;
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
      <WordSearch input={input} term={term} count={count} current={current} more={more}
        change={value => { setTerm(value); setCurrent(0); }} step={step} />
    </div>
    <article ref={article} data-quotable>{content}</article>
  </>;
}

const pageHost = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
  'content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; font-src data: blob:">' +
  '<style>body{margin:0;background:#edf1f7} .docx-wrapper{background:transparent!important;padding:14px!important}' +
  'section.docx{box-shadow:0 2px 9px #1a38531f!important} ::highlight(found){background:#ffe897}' +
  '::highlight(current){background:#ffbc53}' +
  'span[contenteditable]{cursor:text;outline:none}' +
  'span[contenteditable]:hover{outline:1px dotted #92a4bc}' +
  'span[contenteditable]:focus{outline:1px solid #6191cb;outline-offset:1px}' +
  'span[data-changed]{box-shadow:0 2px #5eae95}' +
  'span[contenteditable]:empty::before{content:"\\200b"}' +
  'body.actual .docx-wrapper{zoom:1!important;align-items:safe center}' +
  'section.docx ins{color:#14714e}section.docx del{color:#a63634}</style><body></body>';

function findInPages(doc: Document, query: string) {
  const ranges: Range[] = [];
  if (!query) return ranges;
  for (const paragraph of doc.querySelectorAll('p:not(.docx-comment-popover p)')) {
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

export type WordMode = 'view' | 'editing' | 'dirty' | 'saving';
type WordProps = {
  data: ArrayBuffer; mode: WordMode; onMode: (mode: WordMode) => void; remote: boolean;
  onSave?: (edits: WordDraft['edits']) => Promise<string | undefined>;
};

export function WordPreview({ data, mode, onMode, onSave, remote }: WordProps) {
  const { message, modal } = App.useApp();
  const editing = mode !== 'view';
  const saving = mode === 'saving';
  const runs = useRef<ReturnType<typeof editableRuns>>(new Map());
  const changes = useRef(new Map<string, string>());
  const [actual, setActual] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const toolbar = useRef<HTMLDivElement>(null);
  const input = useRef<InputRef>(null);
  const [doc, setDoc] = useState<Document>();
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [term, setTerm] = useState('');
  const [current, setCurrent] = useState(0);

  function enable(target: Document) {
    try {
      const editable = editableRuns(data, target);
      if (!editable.size) throw Error();
      runs.current = editable;
      editable.forEach(({ id }, span) => {
        span.contentEditable = 'plaintext-only';
        span.spellcheck = false;
        if (changes.current.has(id)) {
          span.textContent = changes.current.get(id)!;
          span.dataset.changed = '';
        }
      });
      onMode(changes.current.size ? 'dirty' : 'editing');
      setError('');
    } catch { setError('此文档无法直接编辑，请用 Word 打开原文件。'); }
  }

  function cancel() {
    const discard = () => {
      changes.current.clear();
      runs.current.clear();
      setError('');
      onMode('view');
      setRevision(n => n + 1);
    };
    if (!changes.current.size) return discard();
    modal.confirm({ title: '放弃未保存的修改？', okText: '放弃修改', cancelText: '继续编辑',
      getContainer: toolbar.current?.ownerDocument.body, autoFocusButton: 'cancel',
      okButtonProps: { danger: true }, onOk: discard });
  }

  async function save() {
    if (!onSave || !doc || mode !== 'dirty' || doc.body.inert) return;
    doc.body.inert = true;
    onMode('saving');
    setError('');
    try {
      const failed = await onSave(Array.from(changes.current, ([id, text]) => ({ id, text })));
      if (failed) { setError(failed); onMode('dirty'); return; }
      changes.current.clear();
      runs.current.clear();
      onMode('view');
      void message.success(remote ? '已保存到远端' : '已保存');
    } catch {
      setError('保存失败，修改仍保留在编辑器中。');
      onMode('dirty');
    } finally { doc.body.inert = false; }
  }

  useEffect(() => { doc?.body.classList.toggle('actual', actual); }, [doc, actual]);
  const restore = useEffectEvent((target: Document) => { if (editing) enable(target); });
  useEffect(() => {
    if (!doc || !editing) return;
    const before = (e: InputEvent) => {
      const insert = e.dataTransfer?.getData('text/plain') ?? e.data ?? '';
      if (/^(insertParagraph|insertLineBreak|insertFromDrop)$/.test(e.inputType) || /[\r\n\t]/.test(insert)) {
        e.preventDefault();
        void message.info('仅支持段内编辑，请去掉换行和制表符。');
      }
    };
    const update = (e: Event) => {
      const span = e.target as HTMLElement;
      const item = runs.current.get(span);
      if (!item) return;
      const text = span.textContent ?? '';
      if (text === item.value) changes.current.delete(item.id);
      else changes.current.set(item.id, text);
      span.toggleAttribute('data-changed', text !== item.value);
      onMode(changes.current.size ? 'dirty' : 'editing');
      setError('');
      // 保持光标位置，输入时不因旧的搜索结果滚动或再次扫描整份文档。
      setTerm('');
      setCurrent(0);
    };
    doc.addEventListener('beforeinput', before);
    doc.addEventListener('input', update);
    return () => {
      doc.removeEventListener('beforeinput', before);
      doc.removeEventListener('input', update);
    };
  }, [doc, editing, message, onMode]);

  useEffect(() => {
    if (!doc) return;
    let active = true;
    setReady(false);
    const observer = new ResizeObserver(() => {
      const wrapper = doc.querySelector<HTMLElement>('.docx-wrapper');
      if (!wrapper) return;
      const width = Math.max(...Array.from(wrapper.children, child => (child as HTMLElement).offsetWidth));
      if (toolbar.current) toolbar.current.style.maxInlineSize = width + 'px';
      const style = doc.defaultView!.getComputedStyle(wrapper);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      wrapper.style.zoom = String(Math.min(1, doc.documentElement.clientWidth / (width + padding)));
    });
    async function render(target: Document) {
      let size = 0;
      unzipSync(new Uint8Array(data), { filter: entry => {
        size += entry.originalSize;
        if (size > 80 * 1024 * 1024) throw Error();
        return false;
      } });
      const { parseAsync, renderDocument } = await import('docx-preview');
      const options = { renderAltChunks: false, useBase64URL: true, ignoreLastRenderedPageBreak: false,
        renderComments: true, renderChanges: true };
      const nodes = await renderDocument(await parseAsync(data, options), options);
      if (!active) return;
      const scroll = target.documentElement.scrollTop;
      target.body.replaceChildren(...nodes);
      target.querySelectorAll('a').forEach(a => a.removeAttribute('href'));
      if (!target.querySelector('section.docx')) throw Error();
      restore(target);
      observer.observe(target.documentElement);
      target.documentElement.scrollTop = scroll;
      setReady(true);
    }
    void render(doc).catch(() => { if (active) setFailed(true); });
    return () => { active = false; observer.disconnect(); };
  }, [doc, data, revision]);
  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    if (e.isComposing || e.defaultPrevented || (!e.ctrlKey && !e.metaKey)) return;
    if (e.key.toLowerCase() === 'f') {
      e.preventDefault();
      input.current?.focus({ cursor: 'all' });
    } else if (editing && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    }
  });
  useEffect(() => {
    if (!doc || failed) return;
    const host = toolbar.current?.ownerDocument;
    const find = (e: KeyboardEvent) => {
      const bar = toolbar.current;
      if (!bar?.getClientRects().length) return;
      if (e.currentTarget === doc || bar.closest('.file-viewer')?.contains(e.target as Node)
        || (e.target === host?.body && host.querySelectorAll('.word-find').length === 1)) shortcut(e);
    };
    const selection = () => host?.dispatchEvent(new Event('selectionchange'));
    host?.addEventListener('keydown', find);
    doc.addEventListener('keydown', find);
    doc.addEventListener('selectionchange', selection);
    return () => {
      host?.removeEventListener('keydown', find);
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
    <div ref={toolbar} className="preview-actions word-find">
      <div className="word-tools">
        {!ready ? <Spin size="small" /> : editing ? <>
          <Button size="small" type="primary" aria-label={remote ? '保存到远端' : '保存'} loading={saving} disabled={!onSave || mode === 'editing'}
            onClick={() => void save()}>{remote ? '保存到远端' : '保存'}</Button>
          <Button size="small" type="text" disabled={saving} onClick={cancel}>取消</Button>
          <small>{mode === 'editing' ? '点击文字编辑，保留原格式' : '未保存'}</small>
        </> : onSave ? <Button type="text" size="small" icon={<EditOutlined />} onClick={() => enable(doc!)}>编辑文字</Button>
          : <small>页面预览</small>}
        {ready && <Button className="word-zoom" type="text" size="small" onClick={() => setActual(value => !value)}>
          {actual ? '适应宽度' : '实际大小'}
        </Button>}
      </div>
      <WordSearch input={input} term={term} count={count} current={current} more={hits.length > count}
        change={value => { setTerm(value); setCurrent(0); }} step={step} />
    </div>
    {error && <Alert type="warning" title={error} />}
    <iframe className="word-pages" title="Word 页面" sandbox="allow-same-origin" srcDoc={pageHost}
      onLoad={event => setDoc(event.currentTarget.contentDocument ?? undefined)} />
  </>;
}
