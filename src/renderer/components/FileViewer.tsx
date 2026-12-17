import { createContext, lazy, Suspense, useCallback, useLayoutEffect, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { App, Button, Modal, Spin } from 'antd';
import { fileKind, openLocal, type WorkspaceFile } from '../lib/workspace-files';

import { PaneDivider } from './PaneDivider';
import type { OfficeCopy } from '@shared/project-files';

const TextEditor = lazy(() => import('./TextEditor'));
const FilePreview = lazy(() => import('./FilePreview'));
type OpenFile = WorkspaceFile & { leaveOrigin?: () => void };
const Viewer = createContext<(file: OpenFile) => void>(file => { if (!file.remote) void openLocal(file.target); });
export const useFileViewer = () => useContext(Viewer);

// 预览关闭后可返回来源。只有转入编辑或引用到草稿时才收起来源窗口。
export function FilePreviewOrigin({ children, onLeave }: { children: ReactNode; onLeave: () => void }) {
  const view = useFileViewer();
  return <Viewer.Provider value={file => view({ ...file, leaveOrigin: onLeave })}>{children}</Viewer.Provider>;
}

function QuoteSelection({ onQuote }: { onQuote: (value: string) => void }) {
  const [text, setText] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const update = () => {
      const selection = window.getSelection();
      const viewer = button.current?.closest('.file-viewer');
      const container = selection?.anchorNode?.parentElement?.closest('[data-quotable]');
      if (!selection?.focusNode || !container || !viewer?.contains(container) || !container.contains(selection.focusNode)) {
        setText('');
        return;
      }
      setText(selection.toString().replace(/^\n+|\n+$/g, ''));
    };
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, []);
  const large = text.length > 8000;
  return <Button size="small" ref={button} type="primary" disabled={!text.trim() || large}
    title={large ? '每次最多引用 8000 个字符' : '选中原文，将文件名和选段放入当前草稿'}
    onMouseDown={event => event.preventDefault()}
    onClick={() => onQuote('\n' + text.split('\n').map(line => '> ' + line).join('\n'))}>
    {large ? '选段过长' : '引用选段'}
  </Button>;
}

interface Props {
  children: ReactNode;
  conversationId: string | null;
  onDock: (docked: boolean) => void;
  onQuote: (file: WorkspaceFile, excerpt: string) => void;
}

export function FileViewer({ children, conversationId, onQuote, onDock }: Props) {
  const { message } = App.useApp();
  const [active, setActive] = useState<OpenFile | null>(null);
  const guard = useRef<((action: () => void) => void) | null>(null);
  const [split, setSplit] = useState(false);
  const [wide, setWide] = useState(() => window.innerWidth >= 1040);
  useEffect(() => {
    const update = () => setWide(window.innerWidth >= 1040);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const editing = !!active?.edit && !active.uploaded;
  const docked = editing && split && wide;
  useLayoutEffect(() => setActive(file => file?.edit ? file : null), [conversationId]);
  useLayoutEffect(() => { onDock(docked); }, [docked, onDock]);
  const latestQuote = useRef(onQuote);
  useLayoutEffect(() => { latestQuote.current = onQuote; }, [onQuote]);
  const quote = useCallback((value: string) => {
    if (!active) return;
    active.leaveOrigin?.();
    latestQuote.current(active, value);
    setActive(null);
  }, [active]);
  const open = useCallback((file: OpenFile) => {
    if (!file.edit && !file.remote && fileKind(file.name) === 'other') return void openLocal(file.target);
    if (!file.remote && file.size && file.size > 32 * 1024 * 1024) {
      message.info('文件较大，将使用系统应用打开');
      return void openLocal(file.target);
    }
    const show = () => setActive(file);
    if (guard.current) guard.current(show);
    else show();
  }, [message]);
  return <Viewer.Provider value={open}>
    <div className="workspace-layout">
      <div className="workspace-stage" inert={editing && !docked}>{children}</div>
      {docked && <PaneDivider pane="editor" />}
      {active && (editing
        ? <Suspense fallback={<Modal open footer={null} onCancel={() => setActive(null)}><Spin /></Modal>}>
            <TextEditor key={JSON.stringify([active.target, active.remote])} file={active}
              guard={guard} docked={docked} wide={wide} onToggle={() => setSplit(!docked)} onClose={() => setActive(null)} />
          </Suspense>
        : <PreviewWindow file={active} conversationId={conversationId} onQuote={quote}
            onClose={() => setActive(null)} onEdit={() => {
              active.leaveOrigin?.();
              setActive({ ...active, leaveOrigin: undefined, edit: true });
            }} />)}
    </div>
  </Viewer.Provider>;
}

function PreviewWindow({ file, conversationId, onQuote, onEdit, onClose }: {
  file: WorkspaceFile; conversationId: string | null; onQuote: (excerpt: string) => void;
  onEdit: () => void; onClose: () => void;
}) {
  const { message } = App.useApp();
  const [copy, setCopy] = useState<OfficeCopy>();
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const kind = fileKind(file.name);
  const office = kind === 'word' || kind === 'sheet';
  const remote = file.remote;

  async function editCopy() {
    if (!remote || busy) return;
    setBusy(true);
    try {
      const result = await window.electronAPI.projectFiles.createCopy(remote);
      if (!result) return;
      if ('error' in result) return void message.error(result.error);
      setCopy(result);
      await openLocal(result.path);
    } catch { message.error('无法创建本机副本'); }
    finally { setBusy(false); }
  }

  async function saveCopy() {
    if (!copy || busy) return;
    setBusy(true);
    try {
      const result = await window.electronAPI.projectFiles.saveCopy(copy.id);
      if ('error' in result) return void message.error(result.error);
      message.success('已保存到远端');
      setRevision(n => n + 1);
    } catch { message.error('保存失败，本机副本仍保留'); }
    finally { setBusy(false); }
  }

  return <Modal open centered width={kind === 'word' ? 'min(1240px, 94vw)' : 'min(1080px, 92vw)'}
    className="file-viewer" onCancel={() => { if (!busy) onClose(); }} closable={!busy} maskClosable={!copy && !busy}
    title={<div className="viewer-title"><span title={file.target}>{file.name}{remote && ' · ' + remote.target.host}</span>
      {!copy && ['code','word'].includes(kind) && <QuoteSelection onQuote={onQuote} />}
      {kind === 'code' && !file.uploaded && <Button size="small" onClick={onEdit}>编辑</Button>}
      {!remote && <Button size="small" onClick={() => openLocal(file.target)}>
        {file.uploaded ? '打开附件' : office ? '编辑原文件' : '打开原文件'}</Button>}
      {remote && office && !copy && <Button size="small" loading={busy} onClick={editCopy}>编辑本机副本</Button>}
    </div>} footer={copy ? <div className="office-copy">
      <span title={copy.path}>请先在本机保存并关闭副本，再保存到远端。</span>
      <Button disabled={busy} title={copy.path} onClick={() => openLocal(copy.path)}>打开本机副本</Button>
      <Button type="primary" loading={busy} onClick={saveCopy}>保存到远端</Button>
    </div> : null}>
    <Suspense fallback={<Spin />}><FilePreview key={revision} file={file} onQuote={onQuote} conversationId={conversationId} /></Suspense>
  </Modal>;
}
