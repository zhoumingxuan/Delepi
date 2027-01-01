import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Badge, Button, Collapse, Flex, Popconfirm, Typography } from 'antd';
import { ArrowUpOutlined, ArrowDownOutlined, ClearOutlined, SettingOutlined, DesktopOutlined,
  CopyOutlined, CheckOutlined, LoadingOutlined } from '@ant-design/icons';
import { fileLocation } from '@shared/project-location';
import type { ProjectPath } from '@shared/project-files';
import { selectedAnswer, type AssistantRow, type AssistantSession, type PendingQuestion } from '../lib/smart-edit-origin';
import { DockClose, DockTitle } from './DockLayout';
import { ChatMessageContent } from './ChatMessageContent';
import { GrowingTextArea } from './GrowingTextArea';
import { QuestionChoices } from './QuestionChoices';
import { RichMarkdown, STREAMING_ACTIVE, STREAMING_FLUSHED } from './RichMarkdown';
import { ThinkingBlock } from './ThinkingBlock';
import { SmartEditIcon } from './SmartEditIcon';
import '../styles/smart-edit.css';

export function notifyFileSaved(file: ProjectPath) {
  window.dispatchEvent(new CustomEvent('smart-edit-applied', { detail: fileLocation(file) }));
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

function visibleTools(row: AssistantRow) {
  return row.tools?.filter(({ toolCall, status }) => toolCall?.name !== 'ask_user' || status === 'error') ?? [];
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
  const last = steps.at(-1);
  const liveThought = active && !!last?.streaming && !!last.thinking;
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
      children: open && parts.map(({ thinking, tools: calls }, i) => {
        const live = liveThought && i === parts.length - 1;
        // 纯思考沿用外层折叠。工具组内每段独立收起，后续增量不重置已展开的历史段落。
        return <Fragment key={i}>
          {thinking && (tools.length
            ? <ThinkingBlock key={live ? 'live' : 'done'} content={thinking} loading={live}
              title={live ? '思考中' : '思考过程'} />
            : <RichMarkdown content={thinking} streaming={live ? STREAMING_ACTIVE : STREAMING_FLUSHED} />)}
          {calls.map(message => <ChatMessageContent key={message.id} message={message} />)}
        </Fragment>;
      }),
    }]} />;
}, (prev, next) => prev.active === next.active && prev.onInspect === next.onInspect && prev.steps.length === next.steps.length &&
  prev.steps.every((row, i) => {
    const step = next.steps[i];
    return row === step || (row.thinking === step.thinking && row.streaming === step.streaming &&
      row.tools === step.tools && row.confirmations === step.confirmations);
  }));

const Row = memo(function Row({ row, loading }: { row: AssistantRow; loading: boolean }) {
  if (row.question) return <div className="assistant-question">{row.question}</div>;
  if (row.compression) return <div role="status" className="assistant-compression">
    {row.compression === 'in-progress' ? <><LoadingOutlined /> 正在压缩上下文…</> :
      row.compression === 'completed' ? '上下文已压缩' : '压缩未完成，已保留原对话'}
  </div>;
  if (row.error) return <div role="status">{row.error}</div>;
  if (row.confirmations) return row.confirmations.map(({ callId, question, answer }) =>
    <Fragment key={callId}>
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
  const { question, options, choice, customAnswer, submitted } = pending;
  return <QuestionChoices question={question} options={options} choice={choice} customAnswer={customAnswer}
    disabled={!!submitted} error={pending.error} onChoose={session.choose} onSubmit={() => session.answer(pending.questionId)} />;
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
  const target = pending?.questionId ?? rows.findLast(row => row.question);
  const lastTarget = useRef<typeof target>(undefined);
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
  useLayoutEffect(() => {
    // 面板恢复时保留阅读位置。新一轮对话或新的待答问题才主动定位。
    if (lastTarget.current === target) return;
    lastTarget.current = target;
    showLatest();
  }, [target]);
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

export const AssistantPanel = memo(function AssistantPanel({ session, onClose, onSettings }: {
  session: AssistantSession; onClose: () => void; onSettings: () => void;
}) {
  const { input, rows, busy, pending, shortcut } = useSyncExternalStore(session.subscribe, session.snapshot);
  const field = useRef<HTMLTextAreaElement>(null);
  const [multimodal, setMultimodal] = useState<boolean>();
  const [unconfigured, setUnconfigured] = useState(false);
  useEffect(() => {
    let active = true;
    function refresh() {
      void window.electronAPI.projectFiles.smartEdit({ action: 'settings' }).then(result => {
        if (active && 'settings' in result) {
          setUnconfigured(!result.settings.baseUrl || !result.settings.model);
          setMultimodal(result.settings.multimodal);
        }
      }).catch(() => {});
    }
    refresh();
    window.addEventListener('smart-edit-configured', refresh);
    return () => { active = false; window.removeEventListener('smart-edit-configured', refresh); };
  }, []);
  const send = () => { if (!busy && input.trim()) void session.ask(input.trim()); };
  const hotkey = navigator.platform.startsWith('Mac') ? '⌘ ⇧ F12' : 'Ctrl + Shift + F12';
  const desktop = shortcut !== undefined && !pending;
  return <aside className="workspace-inspector assistant-panel" aria-label="智能助手">
    <DockTitle pane="inspector" label="智能助手" className="task-heading">
      <strong>智能助手</strong>
      <DockClose label="收起智能助手" onClose={onClose} />
      {pending ? <Badge status="warning" text="等待确认" className="assistant-waiting" /> :
        busy && <LoadingOutlined aria-label="处理中" />}
      <Flex className="assistant-actions" align="center">
        {!!rows.length && <Popconfirm placement="bottom" disabled={busy} title="清空当前对话？"
          description={input ? '未发送的内容也会被清空，操作无法撤销。' : '清空后无法恢复。'}
          okText="清空" cancelText="取消" okButtonProps={{ danger: true, disabled: busy }}
          onConfirm={() => { session.newConversation(); field.current?.focus(); }}>
          <Button type="text" disabled={busy} title="清空对话" aria-label="清空对话" icon={<ClearOutlined />} />
        </Popconfirm>}
        <Button type="text" title="助手设置" aria-label="助手设置" icon={<SettingOutlined />} onClick={onSettings} />
      </Flex>
    </DockTitle>
    <section className="editor-assistant">
      {desktop && <div className="assistant-control" role="status">
        <DesktopOutlined />桌面操作中
        {shortcut && <span>{hotkey} 停止</span>}
      </div>}
      {!!rows.length ? <History rows={rows} busy={busy} pending={pending} session={session} /> :
        <div className="assistant-welcome">
          <SmartEditIcon />
          <strong>{unconfigured ? '连接助手模型' : '有什么可以帮你？'}</strong>
          {unconfigured ? <Button onClick={onSettings} type="primary">配置模型</Button> :
            <span>可以提问、查找本机资料或分析数据。{multimodal && '需要操作电脑时，助手会将屏幕截图发送给模型。'}</span>}
        </div>}
      {pending ? <Flex justify="end" gap="small" wrap className="assistant-answer-actions">
        <Button type="text" onClick={session.stop}>停止回答</Button>
        <Button type="primary" loading={!!pending.submitted} disabled={!selectedAnswer(pending).trim()}
          onClick={() => session.answer(pending.questionId)}>提交答案</Button>
      </Flex> : <div className="assistant-compose">
        <GrowingTextArea ref={field} minRows={1} maxRows={4} aria-label="向智能助手提问"
          placeholder={rows.length ? '继续提问…' : '向智能助手提问…'} value={input} onChange={e => session.setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            send();
          }} />
        {busy ? <Button type="primary" danger={desktop} shape="circle" title={desktop ? '停止操作' : '停止回答'}
          aria-label={desktop ? '停止操作' : '停止回答'} onClick={session.stop} icon={<span className="assistant-stop" />} /> :
          <Button type="primary" shape="circle" disabled={!input.trim() || unconfigured} title="发送" aria-label="发送"
            onClick={send} icon={<ArrowUpOutlined />} />}
      </div>}
    </section>
  </aside>;
});
