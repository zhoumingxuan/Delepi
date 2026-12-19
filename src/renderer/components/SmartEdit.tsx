import { useContext, useEffect, useRef, useState } from 'react';
import { IPC_CONFIG } from '@shared/ipc-channels';
import { SmartEditOrigin } from '../lib/smart-edit-origin';
import { App, Button, Input, Select, Spin } from 'antd';
import { CloseOutlined, CopyOutlined, EditOutlined, HistoryOutlined, SendOutlined, StopOutlined } from '@ant-design/icons';
import type { EditResponse, EditSource, OfficeChange } from '@shared/smart-edit';
import { copyText } from '../lib/workspace-files';
import { DiffView } from './DiffView';
import '../styles/smart-edit.css';

type Snapshot = { source: EditSource; apply: (text?: string) => void };
type Revision = { instruction: string; summary: string; patch: string; changes?: OfficeChange[]; thinking?: string };
type Props = {
  available: boolean;
  suspended?: boolean;
  onDraftChange?: (active: boolean) => void;
  scope: string;
  capture: () => Snapshot | Promise<Snapshot>;
  office?: boolean;
  remote?: boolean;
};
const request = (input: Parameters<Window['electronAPI']['projectFiles']['smartEdit']>[0]) =>
  window.electronAPI.projectFiles.smartEdit(input);

function OfficeDiff({ changes, patch }: { changes: OfficeChange[]; patch: string }) {
  return <div className="office-diff">
    <div className="office-diff-head">
      <span>{changes.length} 处修改</span>
      <Button type="text" size="small" icon={<CopyOutlined />} onClick={() => copyText(patch)}>复制差异</Button>
    </div>
    <div className="office-diff-grid">
      {changes.map(({ label, before, after }) => <div key={label} className="office-diff-row">
        <span>{label}</span>
        <del className="diff-remove" aria-label="原值">{before || '空白'}</del>
        <ins className="diff-add" aria-label="草稿值">{after || '空白'}</ins>
      </div>)}
    </div>
  </div>;
}

// 坐标与遮挡检测均使用编辑器当前所在的文档。
function editorRect(panel: HTMLElement | null) {
  const doc = panel?.ownerDocument;
  const host = doc?.defaultView;
  if (!panel || !host || !doc.hasFocus()) return;
  const root = panel.closest('.text-editor, .file-preview');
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

export function useSmartEdit(props: Props) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<Revision[]>([]);
  const [activeDraft, setActiveDraft] = useState(false);
  const [generation, setGeneration] = useState(0);
  useEffect(() => { props.onDraftChange?.(activeDraft); }, [activeDraft, props.onDraftChange]);
  useEffect(() => {
    if (!props.available || !window.electronAPI?.projectFiles?.smartEdit) return;
    let active = true;
    let revision = 0;
    const refresh = (event?: Event) => {
      const current = ++revision;
      if (event) {
        setGeneration(n => n + 1);
        setHistory([]);
      }
      setOpen(false);
      void request({ action: 'settings' }).then(res => {
        if (active && current === revision) {
          const enabled = 'settings' in res && res.settings.enabled && !!res.settings.baseUrl?.trim() && !!res.settings.model?.trim();
          setEnabled(enabled);
          setOpen(enabled);
        }
      }).catch(() => { if (active && current === revision) setEnabled(false); });
    };
    refresh();
    window.addEventListener('smart-edit-configured', refresh);
    const off = window.electronAPI.on(IPC_CONFIG.CHANGED, payload => {
      if ((payload as { smartEdit?: boolean })?.smartEdit) refresh(new Event('smart-edit-configured'));
    });
    return () => { active = false; off(); window.removeEventListener('smart-edit-configured', refresh); };
  }, [props.available]);
  const visible = enabled && props.available && !props.suspended;
  const show = () => {
    if (!visible) return;
    setOpen(true);
    requestAnimationFrame(() => field.current?.focus());
  };
  const field = useRef<React.ComponentRef<typeof Input.TextArea>>(null);
  const button = visible && !open && <Button size="small" type="text" aria-label="智能编辑" className="smart-trigger"
    aria-expanded={open} title={props.office ? '智能编辑' : /Mac/.test(navigator.platform) ? '智能编辑 (⌘ I)' : '智能编辑 (Ctrl+I)'} icon={<EditOutlined />} onClick={show}>
    {activeDraft ? '继续智能编辑' : '智能编辑'}</Button>;
  const panel = enabled && props.available && <SmartEditPanel key={generation} {...props} open={open && visible}
    history={history} field={field} onDraftChange={setActiveDraft}
    onApplied={revisions => { setHistory(revisions); setOpen(false); setGeneration(n => n + 1); }} onClose={() => setOpen(false)} />;
  return { button, panel, show, visible, activeDraft };
}

function SmartEditPanel({ capture, scope, office, remote, history, field, open, onDraftChange, onApplied, onClose }: Props & {
  open: boolean;
  field: React.RefObject<React.ComponentRef<typeof Input.TextArea> | null>;
  history: Revision[]; onApplied: (revisions: Revision[]) => void; onClose: () => void;
}) {
  const { message } = App.useApp();
  const origin = useContext(SmartEditOrigin);
  const id = useRef('');
  const startedIn = useRef(origin);
  const snapshot = useRef<Snapshot | undefined>(undefined);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState<'running' | 'saving'>();
  const [question, setQuestion] = useState<Extract<EditResponse, { question: string }>>();
  const [error, setError] = useState('');
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [index, setIndex] = useState(0);
  const [past, setPast] = useState(false);
  const list = past ? history : revisions;
  const revision = list[index];
  const latest = !past && revision && index === list.length - 1;
  const panel = useRef<HTMLElement>(null);

  function cancel() {
    const current = id.current;
    id.current = '';
    snapshot.current = undefined;
    if (current) void request({ action: 'cancel', id: current }).catch(() => {});
  }
  useEffect(() => cancel, []);
  useEffect(() => {
    const active = Boolean(busy || question || revisions.length);
    onDraftChange?.(active);
    if (!active) return;
    const protect = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload', protect);
    return () => { window.removeEventListener('beforeunload', protect); onDraftChange?.(false); };
  }, [busy, question, revisions.length, onDraftChange]);
  useEffect(() => {
    if (open && !busy && !past && id.current && panel.current?.getClientRects().length) field.current?.focus();
  }, [busy, past, open, field]);

  function reset() {
    cancel();
    setBusy(undefined);
    setRevisions([]);
    setIndex(0);
    setQuestion(undefined);
    setInput('');
    setError('');
  }

  async function submit(value: string, approval?: 'python' | 'mcp') {
    const instruction = value.trim();
    if (!instruction || busy) return;
    const start = !id.current;
    if (start) id.current = crypto.randomUUID();
    if (start) startedIn.current = origin;
    const current = id.current;
    setBusy('running');
    setError('');
    try {
      if (start) {
        const captured = await capture();
        if (id.current !== current) return;
        snapshot.current = captured;
      }
      let result = await request(start
        ? { action: 'start', id: current, instruction, source: snapshot.current!.source, origin }
        : { action: 'reply', id: current, instruction, approvePython: approval === 'python', approveMcp: approval === 'mcp' });
      if ('capture' in result && id.current === current) {
        result = await request({ action: 'screen', id: current, rect: editorRect(panel.current) });
      }
      if (id.current !== current) return;
      if ('error' in result) throw Error(result.error);
      setInput('');
      setQuestion('question' in result ? result : undefined);
      if ('summary' in result && result.patch) {
        const versions = [...revisions, { instruction, summary: result.summary, patch: result.patch, changes: result.changes, thinking: result.thinking }].slice(-10);
        setRevisions(versions);
        setIndex(versions.length - 1);
      }
    } catch (e) {
      if (id.current !== current) return;
      reset();
      setInput(instruction);
      setError((e as Error).message);
    } finally { if (id.current === current) setBusy(undefined); }
  }

  async function apply() {
    if (!snapshot.current || busy || !latest || question) return;
    const current = id.current;
    setBusy('saving');
    try {
      const result = await request({ action: 'apply', id: current });
      if (id.current !== current) return;
      if ('error' in result) throw Error(result.error);
      if (!('done' in result)) throw Error('未能确认草稿');
      snapshot.current.apply(result.text);
      id.current = '';
      onApplied(revisions.map(({ instruction, summary, patch, changes }) => ({ instruction, summary, patch, changes })));
      message.success(office ? '修改已保存' : '已应用到编辑器，可撤销，保存后写入文件');
    } catch (e) {
      if (id.current !== current) return;
      setError((e as Error).message);
      setBusy(undefined);
      cancel();
    }
  }

  const idle = !busy && !question && !revision && !error;
  const thinking = !busy && (question ? question.thinking : revision?.thinking);
  const disclosure = thinking && <details className="smart-thinking" key={`thinking-${index}`}>
    <summary>查看思考</summary><div>{thinking}</div>
  </details>;
  const otherSession = id.current && (origin.conversationId !== startedIn.current.conversationId ||
    origin.projectId !== startedIn.current.projectId);
  return <section ref={panel} hidden={!open} className="smart-panel" data-idle={idle} aria-label="智能编辑" onKeyDown={e => {
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.stopPropagation();
      if (busy !== 'saving') onClose();
    }
  }}>
    <div className="smart-toolbar">
      <strong><EditOutlined /> {past ? '上次应用' : '智能编辑'}</strong>
      <span>{otherSession ? '原会话草稿' : snapshot.current?.source.kind === 'text' ? snapshot.current.source.selection ? '仅选区' : '当前文件' : scope}</span>
      {list.length > 1 && <Select size="small" aria-label="草稿版本" value={index} onChange={setIndex}
        disabled={!!busy} options={list.map((_, n) => ({ value: n, label: '第 ' + (n + 1) + ' 版' + (n === list.length - 1 ? ' · 最新' : '') }))} />}
      {!id.current && !!history.length && !revisions.length &&
        <Button type="text" size="small" aria-label={past ? '返回编辑' : '上次差异'} icon={<HistoryOutlined />} onClick={() => {
          setPast(!past); setIndex(past ? 0 : history.length - 1);
        }}>{past ? '返回编辑' : '上次差异'}</Button>}
      <Button className="smart-close" type="text" size="small" aria-label="收起智能编辑" title="收起，保留草稿" disabled={busy === 'saving'} onClick={onClose} icon={<CloseOutlined />} />
    </div>
    {revision && !question && <div className="smart-review">
      <div className="smart-intro">
        <div className="smart-summary" title={revision.instruction}>{revision.summary}</div>
        {disclosure}
      </div>
      {revision.changes?.length
        ? <OfficeDiff changes={revision.changes} patch={revision.patch} />
        : <DiffView key={index} patch={revision.patch} compact />}
    </div>}
    {error && <div className="smart-error" role="alert">{error}</div>}
    {question && !busy && <div className="smart-question">
      <strong>{question.question}</strong>
      {disclosure}
      {(question.pythonCode || question.mcpArgs) && <>
        <pre>{question.pythonCode ?? question.mcpArgs}</pre>
        <div><Button size="small" onClick={() => submit('不运行，使用常规工具')}>不运行</Button>
          <Button size="small" onClick={() => submit('允许本次运行', question.mcpArgs ? 'mcp' : 'python')}>允许本次运行</Button></div>
      </>}
      <div>{question.options.map((option, i) => <Button key={i} size="small" onClick={() => submit(option)}>{option}</Button>)}</div>
      <Button type="text" size="small" onClick={reset}>结束本次编辑</Button>
    </div>}
    {busy ? <div className="smart-actions" role="status">
      <Spin size="small" /><span>{busy === 'saving' ? '正在应用修改' : '正在编辑草稿…'}</span>
      {busy === 'running' && <Button size="small" aria-label="停止" onClick={reset} icon={<StopOutlined />}>停止</Button>}
    </div> : !past && <div className="smart-footer">
      {!question?.pythonCode && !question?.mcpArgs && (!revision || latest && !error) && <div className="smart-compose">
        <Input.TextArea ref={field} autoSize={{ minRows: 1, maxRows: 4 }} value={input} variant="borderless"
          aria-label="编辑要求" maxLength={8000} placeholder={question ? '输入你的回答…' : revision ? '继续调整这份草稿…' : '描述想改的内容，按 Enter 生成草稿'}
          onChange={e => setInput(e.target.value)} onPressEnter={e => {
            if (e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault(); void submit(input);
          }} />
        <Button type="primary" size="small" aria-label="发送编辑要求" disabled={!input.trim()} icon={<SendOutlined />} onClick={() => submit(input)} />
      </div>}
      {revision && !question && <div className="smart-actions">
        <span>{error ? '请重新生成草稿' : !latest ? '历史版本仅供查看' : office ? '确认后写入原文件' : '应用后可撤销'}</span>
        <Button size="small" type="text" onClick={reset}>放弃草稿</Button>
        {latest && !question && !error && <Button size="small" type="primary" onClick={apply}>
          {office ? remote ? '应用并保存到远端' : '应用并保存' : '应用到编辑器'}</Button>}
      </div>}
    </div>}
  </section>;
}
