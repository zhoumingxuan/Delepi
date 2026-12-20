import { memo, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Button, Input, type InputRef } from 'antd';
import { ArrowUpOutlined, ArrowDownOutlined, UpOutlined, DownOutlined, PlusOutlined, InfoCircleOutlined,
  CopyOutlined, CheckOutlined, FileTextOutlined, ArrowRightOutlined, LoadingOutlined } from '@ant-design/icons';
import { fileLocation } from '@shared/project-location';
import type { ProjectPath } from '@shared/project-files';
import { AssistantContext, type AssistantRow, type AssistantSession } from '../lib/smart-edit-origin';
import { fileKind, type WorkspaceFile } from '../lib/workspace-files';
import { ThinkingBlock } from './ThinkingBlock';
import { ToolCallGroupCard } from './ToolCallGroupCard';
import { RichMarkdown, STREAMING_ACTIVE, STREAMING_FLUSHED } from './RichMarkdown';
import { SmartEditIcon } from './SmartEditIcon';
import '../styles/smart-edit.css';

export function notifyFileSaved(file: ProjectPath) {
  window.dispatchEvent(new CustomEvent('smart-edit-applied', { detail: fileLocation(file) }));
}

// 坐标与遮挡检测均使用编辑器当前所在的文档。
function editorRect(panel: HTMLElement | null) {
  const doc = panel?.ownerDocument;
  const host = doc?.defaultView;
  if (!panel || !host || !doc.hasFocus()) return;
  const root = panel.closest('.editor-surface');
  const content = root?.querySelector('.editor-body, .sheet-scroll, .word-pages, article[data-quotable]');
  if (!root || !content) return;
  const box = content.getBoundingClientRect();
  const outer = root.getBoundingClientRect();
  const x = Math.ceil(Math.max(0, outer.left, box.left)), y = Math.ceil(Math.max(0, outer.top, box.top));
  const width = Math.floor(Math.min(host.innerWidth, outer.right, box.right) - x);
  const height = Math.floor(Math.min(host.innerHeight, outer.bottom, box.bottom) - y);
  if (width < 32 || height < 32) return;
  for (const dx of [4, width / 2, width - 4]) {
    for (const dy of [4, height / 2, height - 4]) {
      if (!content.contains(doc.elementFromPoint(x + dx, y + dy))) return;
    }
  }
  return { x, y, width, height, panel: host === window ? undefined : host.name };
}

type Props = {
  file: WorkspaceFile;
  selected?: boolean;
  openRef?: RefObject<(() => void) | null>;
  capture?: () => { text: string; selection: boolean } | undefined;
};

function previewText(panel: HTMLElement | null) {
  const root = panel?.closest('.editor-surface');
  const pages = root?.querySelector<HTMLIFrameElement>('iframe.word-pages');
  const selection = pages?.contentDocument?.getSelection()?.toString();
  if (selection) return { text: selection, selection: true };
  const element = pages?.contentDocument?.body ?? root?.querySelector<HTMLElement>('.sheet-scroll, article[data-quotable]');
  return { text: element?.innerText };
}

export function EditorAssistant(props: Props) {
  const session = useContext(AssistantContext);
  if (session === null) return null;
  if (!session) return <div className="assistant-unbound" role="note">
    <InfoCircleOutlined />此文件未从项目中打开，无法使用智能助手。
  </div>;
  return <AssistantPanel session={session} {...props} />;
}

function CopyAnswer({ text }: { text: string }) {
  const [feedback, setFeedback] = useState('');
  useLayoutEffect(() => {
    if (!feedback) return;
    const timeout = setTimeout(() => setFeedback(''), 1800);
    return () => clearTimeout(timeout);
  }, [feedback]);
  return <button type="button" className="assistant-copy" aria-label="复制回答" title="复制回答" onClick={async event => {
    const host = event.currentTarget.ownerDocument.defaultView;
    if (!host) return;
    try {
      await host.navigator.clipboard.writeText(text);
      setFeedback('已复制');
    } catch { setFeedback('复制失败'); }
  }}>{feedback ? <>{feedback === '已复制' && <CheckOutlined />}{feedback}</> : <CopyOutlined />}</button>;
}

const Row = memo(function Row({ row, loading }: { row: AssistantRow; loading: boolean }) {
  if (row.question) return <div className="assistant-question"><small>{row.file}</small>{row.question}</div>;
  if (row.error) return <div role="status">{row.error}</div>;
  if (row.tools) return <ToolCallGroupCard countOnly messages={row.tools} />;
  return <>
    {row.thinking && <ThinkingBlock content={row.thinking} loading={loading && !row.content} defaultExpanded />}
    {row.content && <RichMarkdown content={row.content} streaming={loading ? STREAMING_ACTIVE : STREAMING_FLUSHED} />}
    {row.content && row.final && !loading && <CopyAnswer text={row.content} />}
    {loading && !row.content && !row.thinking && <small role="status">正在回答…</small>}
  </>;
});

const History = memo(function History({ rows, busy }: { rows: AssistantRow[]; busy: boolean }) {
  const history = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [away, setAway] = useState(false);
  const latest = rows.findLast(row => row.question);
  function toEnd() {
    const node = history.current;
    if (node) node.scrollTop = node.scrollHeight;
    follow.current = true;
    setAway(false);
  }
  useLayoutEffect(() => { toEnd(); }, [latest]);
  useLayoutEffect(() => {
    if (follow.current) toEnd();
  }, [rows]);
  useLayoutEffect(() => {
    const node = history.current!;
    const observer = new ResizeObserver(() => {
      if (follow.current) toEnd();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div className="assistant-history">
    <div className="assistant-log" ref={history} onScroll={e => {
      const node = e.currentTarget;
      const atEnd = node.scrollHeight - node.clientHeight - node.scrollTop < 16;
      if (atEnd === follow.current) return;
      follow.current = atEnd;
      setAway(!atEnd);
    }}>
      {rows.map((row, i) => <Row row={row} loading={busy && i === rows.length - 1} key={i} />)}
    </div>
    {away && <Button shape="circle" size="small" className="assistant-latest" title="回到最新回答"
      aria-label="回到最新回答" icon={<ArrowDownOutlined />} onClick={toEnd} />}
  </div>;
});

function AssistantPanel({ session, file, capture, openRef, selected }: Props & { session: AssistantSession }) {
  const { expanded, busy, rows, input } = useSyncExternalStore(session.subscribe, session.snapshot);
  const panel = useRef<HTMLElement>(null);
  const field = useRef<InputRef>(null);
  const change = session.setInput;
  useLayoutEffect(() => {
    if (!openRef) return;
    openRef.current = () => { session.expand(true); field.current?.focus(); };
    return () => { openRef.current = null; };
  }, [session, openRef]);
  useLayoutEffect(() => {
    if (expanded) field.current?.focus();
  }, [expanded]);
  function send() {
    if (busy || !input.trim()) return;
    const context = capture ? capture() : previewText(panel.current);
    const path = file.remote?.relative ?? file.target;
    if (!expanded) session.expand(true);
    void session.ask(input.trim(), { name: file.name, path, ...context,
      kind: kind === 'word' || kind === 'sheet' ? kind : 'text' }, editorRect(panel.current));
  }
  const address = session.project.kind === 'ssh' ? session.project.ssh.host : '本机';
  const origin = [file.projectName, address].filter(Boolean).join(' · ');
  const inputLabel = selected ? '询问选中的内容…' : '询问当前文件或项目…';
  const kind = fileKind(file.name);
  const examples = selected ? ['解释选中的内容', '检查选中的内容有没有问题']
    : kind === 'code' ? ['解释这个文件的作用', '检查代码中的潜在问题']
    : kind === 'sheet' ? ['概括表格内容', '检查数据中有哪些异常'] : ['概括文件内容', '提取关键信息'];
  return <section className="editor-assistant" ref={panel} aria-label="智能助手" data-open={expanded} data-conversation={!!rows.length}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) session.expand(false);
    }}>
    <div className="assistant-head">
      {expanded ? <>
        <div className="assistant-title">{busy ? <LoadingOutlined /> : <SmartEditIcon />}<strong>智能助手</strong></div>
        <span className="assistant-origin" title={origin}>{file.projectName || address}</span>
        {!!rows.length && !busy && <Button type="text" size="small" title="新对话" aria-label="新对话"
          icon={<PlusOutlined />} onClick={() => { session.close(); field.current?.focus(); }} />}
        <Button type="text" size="small" title="收起智能助手" aria-label="收起智能助手" icon={<DownOutlined />} onClick={() => session.expand(false)} />
      </> : <button className="assistant-toggle" type="button" title="展开智能助手" aria-label="展开智能助手"
        aria-expanded={false} onClick={() => session.expand(true)}>
        {busy ? <LoadingOutlined /> : <SmartEditIcon />}<strong>智能助手</strong><UpOutlined />
      </button>}
    </div>
    {expanded && (rows.length ? <History rows={rows} busy={busy} /> : !input && <div className="assistant-examples">
      {examples.map(text => <button key={text} type="button" onClick={() => {
        change(text); field.current?.focus({ cursor: 'end' });
      }}>{text}<ArrowRightOutlined /></button>)}
    </div>)}
    <div className="assistant-compose">
      <Input.TextArea ref={field} variant="borderless" autoSize={{ minRows: 1, maxRows: 4 }} aria-label="向智能助手提问"
        placeholder={inputLabel} value={input} onChange={e => change(e.target.value)}
        onPressEnter={e => {
          if (e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          send();
        }} />
      {expanded && <span className="assistant-source" title={file.target}>
        <FileTextOutlined /><span>{file.name}</span>{selected && <em>选区</em>}
      </span>}
      {!expanded && !input && !busy && openRef && <kbd>{navigator.platform.startsWith('Mac') ? '⌘ I' : 'Ctrl I'}</kbd>}
      {busy ? <button className="assistant-send" type="button" title="停止回答" aria-label="停止回答" onClick={session.stop}>
        <span className="assistant-stop" /></button> :
        <button className="assistant-send" type="button" disabled={!input.trim()} title="发送" aria-label="发送"
          onClick={send}><ArrowUpOutlined /></button>}
    </div>
  </section>;
}
