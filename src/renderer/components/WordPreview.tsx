import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, type InputRef } from 'antd';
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

export function WordPreview({ blocks }: { blocks: WordBlock[] }) {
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
