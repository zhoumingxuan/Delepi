import { Fragment, memo, useCallback, useContext, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { Badge, Button, Collapse, Flex, Input, Radio, Tag, Typography, type InputRef } from 'antd';
import { ArrowUpOutlined, ArrowDownOutlined, UpOutlined, DownOutlined, PlusOutlined, InfoCircleOutlined,
  CopyOutlined, CheckOutlined, DatabaseOutlined, FileTextOutlined, HistoryOutlined, ArrowRightOutlined, LoadingOutlined } from '@ant-design/icons';
import { fileLocation } from '@shared/project-location';
import type { ProjectPath } from '@shared/project-files';
import { memoryChoices, type AssistantMemory } from '@shared/smart-edit';
import { AssistantContext, selectedAnswer, type AssistantRow, type AssistantSession, type PendingQuestion } from '../lib/smart-edit-origin';
import { fileKind, type WorkspaceFile } from '../lib/workspace-files';
import { ChatMessageContent } from './ChatMessageContent';
import { RichMarkdown, STREAMING_ACTIVE, STREAMING_FLUSHED } from './RichMarkdown';
import { SmartEditIcon } from './SmartEditIcon';
import '../styles/smart-edit.css';

const assistantScope = '助手提供解答和建议，不直接修改文件。';
const [saveMemory, skipMemory] = memoryChoices;

function previewLine(content: string) {
  const [first, next] = content.slice(0, 360).trim().split(/\r?\n/, 2);
  if (/^(```|~~~)/.test(first)) return '查看代码';
  if (/^\|/.test(first) || (first.includes('|') && /^\s*:?-+\s*\|/.test(next))) return '查看表格';
  return first.replace(/^([#>]+|[-*+])\s+/, '').replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|__|`/g, '');
}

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
  const element = root?.querySelector<HTMLElement>('.sheet-scroll, article[data-quotable]');
  return { text: element?.innerText };
}

export function EditorAssistant(props: Props) {
  const session = useContext(AssistantContext);
  if (session === null) return null;
  if (!session) return <div className="assistant-unbound" role="note">
    <InfoCircleOutlined />请从项目中打开文件以使用智能助手。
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
  return <Button type="text" size="small" className="assistant-copy" aria-label="复制回答" title="复制回答" onClick={async event => {
    const host = event.currentTarget.ownerDocument.defaultView;
    if (!host) return;
    try {
      await host.navigator.clipboard.writeText(text);
      setFeedback('已复制');
    } catch { setFeedback('复制失败'); }
  }}>{feedback ? <>{feedback === '已复制' && <CheckOutlined />}{feedback}</> : <CopyOutlined />}</Button>;
}

function MemoryList({ entries, showRelations }: { entries: AssistantMemory[]; showRelations?: boolean }) {
  return <div className="assistant-memory-list">
    {entries.map(entry => <article key={entry.id} className="assistant-memory-entry">
      <Flex align="baseline" gap="small">
        <Tag bordered={false}>{entry.type}</Tag><strong>{entry.title}</strong>
      </Flex>
      <div>{entry.content}</div>
      <div className="assistant-memory-scope"><span>适用场景</span>{entry.applicable_scenes}</div>
      {showRelations && !!entry.related_ids?.length && <div className="assistant-memory-scope"><span>关联记忆</span>{entry.related_ids.join('、')}</div>}
    </article>)}
  </div>;
}

function MemoryResult({ entries, saved }: { entries: AssistantMemory[]; saved: boolean }) {
  return <Collapse ghost size="small" className="assistant-memory-result" items={[{
    key: 'memory',
    label: <Flex align="center" gap="small">
      <span>{saved ? '已录入项目记忆' : '未录入记忆'}</span>
      <Typography.Text type="secondary" ellipsis>{entries.length > 1 ? `共 ${entries.length} 条` : entries[0].title}</Typography.Text>
    </Flex>,
    children: <MemoryList entries={entries} showRelations />,
  }]} />;
}

function visibleTools(row: AssistantRow) {
  return row.tools?.filter(({ toolCall, status }) => {
    if (toolCall?.name === 'ask_user') return status === 'error';
    if (toolCall?.name !== 'record_memories') return true;
    return (status === 'success' || status === 'error') && !row.confirmations?.some(entry => entry.callId === toolCall.callId);
  }) ?? [];
}

// 以第一段思考或工具调用为锚点。流式追加、并发结果乱序到达都不会重置用户的展开选择。
const ProcessGroup = memo(function ProcessGroup({ steps, active, onInspect }: {
  steps: AssistantRow[]; active: boolean; onInspect: () => void;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const parts = steps.map(row => ({ thinking: row.thinking, tools: visibleTools(row) }));
  const tools = parts.flatMap(part => part.tools);
  const thinking = parts.some(part => part.thinking);
  if (!thinking && !tools.length) return null;
  // 助手消息区分中止与失败，底层工具在两种情况下都可能返回 error。
  const running = tools.some(tool => tool.status === 'loading');
  const failed = tools.some(tool => tool.status === 'error');
  const liveThought = active && !!steps.at(-1)?.thinking;
  const title = liveThought ? '思考中' : running ? '正在调用工具' :
    active ? '处理中' : thinking ? '思考过程' : '';
  const open = expanded ?? (liveThought && !tools.length);
  return <Collapse ghost size="small" className="assistant-process" destroyOnHidden
    activeKey={open ? ['process'] : []} onChange={keys => {
      if (keys.length) onInspect();
      setExpanded(!!keys.length);
    }} items={[{
      key: 'process',
      label: <Flex align="center" gap="small" wrap>
        {(active || running) && <LoadingOutlined />}
        {title && <span>{title}</span>}
        {!!tools.length && <span>共调用工具 {tools.length} 次</span>}
        {failed && <Typography.Text type="danger">有调用失败</Typography.Text>}
      </Flex>,
      children: open && parts.map(({ thinking, tools }, i) => <Fragment key={i}>
        {thinking && <RichMarkdown content={thinking}
          streaming={liveThought && i === parts.length - 1 ? STREAMING_ACTIVE : STREAMING_FLUSHED} />}
        {tools.map(message => <ChatMessageContent key={message.id} message={message} />)}
      </Fragment>),
    }]} />;
}, (prev, next) => prev.active === next.active && prev.onInspect === next.onInspect && prev.steps.length === next.steps.length &&
  prev.steps.every((row, i) => {
    const step = next.steps[i];
    return row === step || (row.thinking === step.thinking && row.tools === step.tools && row.confirmations === step.confirmations);
  }));

const Row = memo(function Row({ row, loading }: { row: AssistantRow; loading: boolean }) {
  if (row.question) return <div className="assistant-question"><small>{row.file}</small>{row.question}</div>;
  if (row.compression) return <div role="status" className="assistant-compression">
    {row.compression === 'in-progress' ? <><LoadingOutlined /> 正在压缩上下文…</> :
      row.compression === 'completed' ? '上下文已压缩' : '压缩未完成，已保留原对话'}
  </div>;
  if (row.error) return <div role="status">{row.error}</div>;
  if (row.confirmations) return row.confirmations.map(({ callId, question, answer, memories }) => memories
    ? <MemoryResult key={callId} entries={memories} saved={answer === saveMemory} />
    : <Fragment key={callId}>
      <RichMarkdown content={question} />
      <div className="assistant-question">{answer}</div>
    </Fragment>);
  return <>
    {row.content && <RichMarkdown content={row.content} streaming={loading ? STREAMING_ACTIVE : STREAMING_FLUSHED} />}
    {row.content && row.final && !loading && <CopyAnswer text={row.content} />}
    {loading && !row.content && !row.thinking && <small role="status">正在回答…</small>}
  </>;
});

function Question({ session, pending }: { session: AssistantSession; pending: PendingQuestion }) {
  const title = useId();
  const { question, options, choice, customAnswer, submitted, memories } = pending;
  if (memories) return <div className="assistant-choices assistant-memory-request" role="group" aria-labelledby={title}>
    <Flex align="baseline" gap="small" id={title} className="assistant-prompt" aria-live="polite">
      <DatabaseOutlined /><strong>{question}</strong>
    </Flex>
    <MemoryList entries={memories} />
    {pending.error && <Typography.Text type="danger" role="alert">{pending.error}</Typography.Text>}
  </div>;
  return <div className="assistant-choices"
    onKeyDown={e => {
      if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
      if (!(e.target as HTMLElement).matches('input, textarea')) return;
      e.preventDefault();
      if (!e.repeat) void session.answer(pending.questionId);
    }}>
    <div id={title} className="assistant-prompt" aria-live="polite"><RichMarkdown content={question} /></div>
    <Radio.Group orientation="vertical" aria-labelledby={title} value={choice} disabled={!!submitted}
      onChange={event => session.choose(event.target.value)}>
      {options.map((option, i) => <Radio key={i} value={i}>{option}</Radio>)}
      <Radio value="custom">自行填写</Radio>
    </Radio.Group>
    {choice === 'custom' && <Input.TextArea autoFocus disabled={!!submitted} aria-label="自行填写答案"
      placeholder="输入你的答案…" autoSize={{ minRows: 2, maxRows: 5 }} value={customAnswer}
      onChange={e => session.choose('custom', e.target.value)} />}
    {pending.error && <Typography.Text type="danger" role="alert">{pending.error}</Typography.Text>}
  </div>;
}

const Transcript = memo(function Transcript({ rows, busy, onInspect }: {
  rows: AssistantRow[]; busy: boolean; onInspect: () => void;
}) {
  const items: ReactNode[] = [];
  let steps: AssistantRow[] = [];
  let first = 0;
  for (const [i, row] of rows.entries()) {
    const last = i === rows.length - 1;
    if (row.thinking || row.tools) {
      if (!steps.length) first = i;
      steps.push(row);
    }
    // 同一轮可能既有思考又有正文，确认结果也必须保留在原来的位置。
    const separate = row.question || (row.content && /\S/.test(row.content)) || row.error || row.compression || row.confirmations?.length;
    if (!separate && !last) continue;
    if (steps.length) {
      items.push(<ProcessGroup key={'process-' + first} steps={steps} active={busy && !separate} onInspect={onInspect} />);
      steps = [];
      if (!separate) continue;
    }
    items.push(<Row key={i} row={row} loading={busy && last} />);
  }
  return items;
});

const History = memo(function History({ rows, busy, pending, session }: {
  rows: AssistantRow[]; busy: boolean; pending?: PendingQuestion; session: AssistantSession;
}) {
  const history = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const pauseFollow = useCallback(() => { follow.current = false; }, []);
  const [away, setAway] = useState(false);
  const latest = rows.findLast(row => row.question);
  function toEnd() {
    const node = history.current;
    if (node) node.scrollTop = node.scrollHeight;
    follow.current = true;
    setAway(false);
  }
  function trackPosition(allowResume = true) {
    const node = history.current!;
    if (!node.clientHeight) return;
    const atEnd = node.scrollHeight - node.clientHeight - node.scrollTop < 8;
    // 手动展开时动画首帧可能尚未溢出，不能据此恢复自动跟随。
    if (allowResume || !atEnd) follow.current = atEnd;
    const prompt = node.querySelector('.assistant-choices');
    setAway(!atEnd && (!prompt || prompt.getBoundingClientRect().top > node.getBoundingClientRect().top + 8));
  }
  function showLatest() {
    const node = history.current!;
    if (!node.clientHeight) return;
    const question = node.querySelector('.assistant-choices');
    if (!question) return toEnd();
    node.scrollTop += question.getBoundingClientRect().top - node.getBoundingClientRect().top;
    trackPosition();
  }
  useLayoutEffect(showLatest, [latest, pending?.questionId]);
  useLayoutEffect(() => {
    if (follow.current && !pending) toEnd();
  }, [rows, pending]);
  useLayoutEffect(() => {
    const node = history.current!;
    // Markdown 排版、过程展开和面板缩放都可能在消息渲染后改变可滚动高度。
    const observer = new ResizeObserver(entries => {
      if (!node.clientHeight) return;
      if (follow.current && entries.some(entry => entry.target === node)) showLatest();
      else if (follow.current && node.getAttribute('aria-busy') === 'true') toEnd();
      else trackPosition(false);
    });
    observer.observe(node);
    observer.observe(content.current!);
    return () => observer.disconnect();
  }, []);
  return <div className="assistant-history">
    <div className="assistant-log" ref={history} aria-busy={busy && !pending} onScroll={() => trackPosition()}>
      <div className="assistant-transcript" ref={content}>
        <Transcript rows={rows} busy={busy && !pending} onInspect={pauseFollow} />
        {pending && <Question key={pending.questionId} pending={pending} session={session} />}
      </div>
    </div>
    {away && <Button shape="round" size="small" className="assistant-latest"
      aria-label={pending ? '回到最新提问' : '回到最新回答'} icon={<ArrowDownOutlined />} onClick={showLatest}>回到最新</Button>}
  </div>;
});

function AssistantResize({ session, height }: { session: AssistantSession; height: number }) {
  const drag = useRef<{ y: number; height: number; total: number } | null>(null);
  const resize = (next: number) => session.resize(Math.min(85, Math.max(15, Math.round(next))));
  return <div className="assistant-resize" tabIndex={0} role="separator" aria-label="智能助手高度"
    aria-orientation="horizontal" aria-valuemin={15} aria-valuemax={85} aria-valuenow={height}
    title="拖动调整高度，双击恢复"
    onDoubleClick={() => session.resize()}
    onPointerDown={event => {
      if (event.button !== 0) return;
      const panel = event.currentTarget.parentElement!;
      const total = panel.parentElement!.clientHeight;
      if (!total) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { y: event.clientY, height: panel.getBoundingClientRect().height, total };
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (start) resize((start.height + start.y - event.clientY) * 100 / start.total);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={event => {
      const panel = event.currentTarget.parentElement!;
      const current = panel.clientHeight * 100 / panel.parentElement!.clientHeight;
      if (event.key === 'ArrowUp') resize(current + 5);
      else if (event.key === 'ArrowDown') resize(current - 5);
      else if (event.key === 'Home') resize(15);
      else if (event.key === 'End') resize(85);
      else if (event.key === 'Enter') session.resize();
      else return;
      event.preventDefault();
    }} />;
}

function AssistantPanel({ session, file, capture, openRef, selected }: Props & { session: AssistantSession }) {
  const { expanded, busy, rows, input, pending, height } = useSyncExternalStore(session.subscribe, session.snapshot);
  const panel = useRef<HTMLElement>(null);
  const field = useRef<InputRef>(null);
  const change = session.setInput;
  const path = file.remote?.relative ?? file.target;
  const visible = !pending || session.showsQuestion(path);
  useLayoutEffect(() => {
    if (!openRef || !visible) return;
    openRef.current = () => { session.expand(true); field.current?.focus(); };
    return () => { openRef.current = null; };
  }, [session, openRef, visible]);
  useLayoutEffect(() => {
    if (expanded) field.current?.focus();
  }, [expanded]);
  if (!visible) return null;
  function send() {
    if (busy || !input.trim()) return;
    const context = capture ? capture() : previewText(panel.current);
    if (!expanded) session.expand(true);
    void session.ask(input.trim(), { name: file.name, path, ...context,
      kind: kind === 'word' || kind === 'sheet' ? kind : 'text' }, editorRect(panel.current));
  }
  const address = session.project.kind === 'ssh' ? session.project.ssh.host : '本机';
  const origin = [file.projectName, address].filter(Boolean).join(' · ');
  const inputLabel = selected ? '针对选中内容提问…' : expanded ? (rows.length ? '继续提问…' : '向智能助手提问…') : assistantScope;
  const lastQuestion = !expanded && !pending && rows.findLast(row => row.question);
  const recent = rows.at(-1);
  const waiting = pending && <Badge className="assistant-waiting" status="warning" text="待确认" role="status" />;
  const kind = fileKind(file.name);
  const examples = selected ? ['这段内容是什么意思？', '这段内容有哪些问题？']
    : kind === 'code' ? ['这段代码有什么作用？', '哪些地方可能出错？']
    : kind === 'sheet' ? ['汇总表格数据', '查找异常值'] : ['概括文件内容', '提取关键信息'];
  return <section className="editor-assistant" ref={panel} aria-label="智能助手" data-open={expanded} data-conversation={!!rows.length}
    data-pending={!!pending} data-resized={!!height}
    style={expanded && rows.length && (height || !pending) ? { height: (height ?? 46) + '%' } : undefined}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) session.expand(false);
    }}>
    {expanded && !!rows.length && <AssistantResize session={session} height={height ?? 46} />}
    {lastQuestion && <Button className="assistant-recent" type="text" size="small" aria-label="查看历史对话"
      onClick={() => session.expand(true)}>
      <HistoryOutlined />
      <span className="assistant-recent-question">{lastQuestion.question}</span>
      <span className="assistant-recent-answer">{recent?.compression === 'in-progress' ? '正在压缩上下文…' :
        recent?.error || (recent?.content && previewLine(recent.content)) || (busy ? '正在回答…' : '查看历史对话')}</span>
      <ArrowRightOutlined />
    </Button>}
    <div className="assistant-head">
      {expanded ? <>
        <div className="assistant-title">{busy && !pending ? <LoadingOutlined /> : <SmartEditIcon />}<strong>智能助手</strong></div>
        <span className="assistant-origin" title={origin}>{file.projectName || address}</span>
        {!!rows.length && !pending && <span className="assistant-hint" title={assistantScope}>
          <InfoCircleOutlined /><span>{assistantScope}</span>
        </span>}
        {waiting}
        {!!rows.length && !busy && <Button type="text" size="small" title="新对话" aria-label="新对话"
          icon={<PlusOutlined />} onClick={() => { session.newConversation(); field.current?.focus(); }} />}
        <Button type="text" size="small" title="收起智能助手" aria-label="收起智能助手" icon={<DownOutlined />} onClick={() => session.expand(false)} />
      </> : <Button className="assistant-toggle" type="text" size="small" title={assistantScope} aria-label="展开智能助手"
        aria-expanded={false} onClick={() => session.expand(true)}>
        {busy && !pending ? <LoadingOutlined /> : <SmartEditIcon />}<strong>智能助手</strong><UpOutlined />
      </Button>}
    </div>
    {expanded && !rows.length && <div className="assistant-scope">
      <InfoCircleOutlined /><span>可以提问、查资料或分析数据。助手不会直接修改文件，你可以参考建议手动编辑。</span>
    </div>}
    {!!rows.length && <History rows={rows} busy={busy} pending={pending} session={session} />}
    {expanded && !rows.length && !input && <Flex wrap gap="small" className="assistant-examples">
      {examples.map(text => <Button key={text} variant="filled" color="default" icon={<ArrowRightOutlined />} iconPlacement="end" onClick={() => {
        change(text); field.current?.focus({ cursor: 'end' });
      }}>{text}</Button>)}
    </Flex>}
    {pending ? expanded ? <Flex justify="end" gap="small" wrap className="assistant-answer-actions">
      <Button type="text" onClick={session.stop}>停止回答</Button>
      {pending.memories ? <Flex gap="small" key={pending.questionId} className="assistant-memory-actions">
        <Button loading={pending.submitted === skipMemory} disabled={!!pending.submitted}
          onClick={() => session.answer(pending.questionId, skipMemory)}>{skipMemory}</Button>
        <Button type="primary" loading={pending.submitted === saveMemory} disabled={!!pending.submitted}
          onClick={() => session.answer(pending.questionId, saveMemory)}>
          {pending.memories.length > 1 ? '全部录入' : '录入记忆'}
        </Button>
      </Flex> : <Button type="primary" loading={!!pending.submitted} disabled={!selectedAnswer(pending).trim()}
        onClick={() => session.answer(pending.questionId)}>提交答案</Button>}
    </Flex> : <Button type="text" className="assistant-resume" onClick={() => session.expand(true)}>
      {waiting}<Typography.Text ellipsis>{previewLine(pending.question)}</Typography.Text><ArrowRightOutlined />
    </Button> : <div className="assistant-compose">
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
      {busy ? <Button type="primary" shape="circle" title="停止回答" aria-label="停止回答" onClick={session.stop}
        icon={<span className="assistant-stop" />} /> :
        <Button type="primary" shape="circle" disabled={!input.trim()} title="发送" aria-label="发送"
          onClick={send} icon={<ArrowUpOutlined />} />}
    </div>}
  </section>;
}
