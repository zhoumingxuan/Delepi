import { fileLocation } from '@shared/project-location';
import type { ProjectPath } from '@shared/project-files';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { SmartEditOrigin } from '../lib/smart-edit-origin';
import { App, Button, Input, Select, Spin } from 'antd';
import { SmartEditIcon } from './SmartEditIcon';
import { CopyOutlined, DownOutlined, HistoryOutlined, SendOutlined, StopOutlined, UpOutlined } from '@ant-design/icons';
import type { EditResponse, EditSource, OfficeChange } from '@shared/smart-edit';
import { copyText } from '../lib/workspace-files';
import { DiffView } from './DiffView';
import '../styles/smart-edit.css';

export function notifySmartEdit(file: ProjectPath) {
  window.dispatchEvent(new CustomEvent('smart-edit-applied', { detail: fileLocation(file) }));
}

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

// 分离编辑器仍由同一页面管理。首个编辑器读取一次配置，保存设置后统一刷新。
// 每个编辑器自己的对话、草稿、撤销历史都留在组件内。
type SettingsListener = (enabled: boolean, changed: boolean) => void;
const listeners = new Set<SettingsListener>();
let enabledSetting: boolean | undefined;
let settingsVersion = 0;
async function loadSetting(event?: Event) {
  const version = ++settingsVersion;
  if (event) {
    enabledSetting = undefined;
    listeners.forEach(listener => listener(false, true));
  }
  const response = await request({ action: 'settings' }).catch(() => undefined);
  if (version !== settingsVersion) return;
  enabledSetting = !!response && 'settings' in response && response.settings.enabled &&
    !!response.settings.baseUrl?.trim() && !!response.settings.model?.trim();
  listeners.forEach(listener => listener(enabledSetting!, false));
}
function subscribeSettings(listener: SettingsListener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener('smart-edit-configured', loadSetting);
    void loadSetting();
  } else if (enabledSetting !== undefined) listener(enabledSetting, false);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener('smart-edit-configured', loadSetting);
      settingsVersion++;
      enabledSetting = undefined;
    }
  };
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
    return subscribeSettings((enabled, changed) => {
      if (changed) {
        setGeneration(n => n + 1);
        setHistory([]);
      }
      setEnabled(enabled);
      setOpen(enabled);
    });
  }, [props.available]);
  const visible = enabled && props.available && !props.suspended;
  const show = () => {
    if (!visible) return;
    setOpen(true);
    requestAnimationFrame(() => field.current?.focus());
  };
  const field = useRef<React.ComponentRef<typeof Input.TextArea>>(null);
  const panel = enabled && props.available && <SmartEditPanel key={generation} {...props} open={open && visible} onExpand={show}
    history={history} field={field} onDraftChange={setActiveDraft}
    onApplied={revisions => { setHistory(revisions); setOpen(false); setGeneration(n => n + 1); }} onCollapse={() => setOpen(false)} />;
  return { panel, show, visible, activeDraft };
}

function SmartEditPanel({ capture, scope, office, remote, history, field, open, suspended, onExpand, onDraftChange, onApplied, onCollapse }: Props & {
  open: boolean;
  onExpand: () => void;
  field: React.RefObject<React.ComponentRef<typeof Input.TextArea> | null>;
  history: Revision[]; onApplied: (revisions: Revision[]) => void; onCollapse: () => void;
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
  const trigger = useRef<React.ComponentRef<typeof Button>>(null);
  const contentId = useId();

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
  const action = open ? '收起智能编辑' : '展开智能编辑';
  const shortcut = office ? '' : /Mac/.test(navigator.platform) ? ' (⌘ I)' : ' (Ctrl+I)';
  const status = busy ? '编辑中' : question ? '待回答' : revisions.length ? '有草稿' : '';
  return <section ref={panel} hidden={suspended} className="smart-panel" data-idle={idle} data-open={open} aria-label="智能编辑" onKeyDown={e => {
    if (open && e.key === 'Escape' && !e.nativeEvent.isComposing && !e.defaultPrevented) {
      e.stopPropagation();
      if (busy !== 'saving') {
        onCollapse();
        trigger.current?.focus();
      }
    }
  }}>
    <div className="smart-toolbar">
      <Button ref={trigger} className="smart-trigger" type="text" size="small" aria-label={action}
        aria-expanded={open} aria-controls={contentId} title={open ? action : action + shortcut}
        disabled={busy === 'saving'} onClick={open ? onCollapse : onExpand}>
        <SmartEditIcon />智能编辑{open ? <UpOutlined /> : <DownOutlined />}
      </Button>
      {!open && status && <span>{status}</span>}
      {open && <>
        <span>{past ? '上次应用' : otherSession ? '原会话草稿' : snapshot.current?.source.kind === 'text' ? snapshot.current.source.selection ? '仅选区' : '当前文件' : scope}</span>
        {list.length > 1 && <Select size="small" aria-label="草稿版本" value={index} onChange={setIndex}
          disabled={!!busy} options={list.map((_, n) => ({ value: n, label: '第 ' + (n + 1) + ' 版' + (n === list.length - 1 ? ' · 最新' : '') }))} />}
        {!id.current && !!history.length && !revisions.length &&
          <Button type="text" size="small" aria-label={past ? '返回编辑' : '上次差异'} icon={<HistoryOutlined />} onClick={() => {
            setPast(!past); setIndex(past ? 0 : history.length - 1);
          }}>{past ? '返回编辑' : '上次差异'}</Button>}
      </>}
    </div>
    <div id={contentId} className="smart-content" hidden={!open}>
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
    </div>
  </section>;
}
