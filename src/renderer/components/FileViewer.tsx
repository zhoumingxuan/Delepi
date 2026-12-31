import type { WordMode } from './WordPreview';
import { createContext, lazy, Suspense, useCallback, useLayoutEffect, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { App, Button, Modal, Spin } from 'antd';
import { fileKind, openLocal, type PreviewFormat, type WorkspaceFile } from '../lib/workspace-files';

import { IPC_DIALOG } from '@shared/ipc-channels';
import { usePanelDocument } from './PanelWindow';
import '../styles/workspace.css';
import { PaneDivider } from './PaneDivider';
import { ViewSection } from './WorkspaceViews';
import { DockLayout } from './DockLayout';
import { openFileLimit, openSizeError, type OfficeCopy } from '@shared/project-files';

import { EditingFiles } from '../lib/editing-files';
import { EditorWorkspace, ReturnToEditor, useEditorWorkspace } from './EditorWorkspace';
const FilePreview = lazy(() => import('./FilePreview'));
type OpenFile = WorkspaceFile & { leaveOrigin?: () => void; preview?: PreviewFormat };
const Viewer = createContext<(file: OpenFile) => void>(file => { if (!file.remote) void openLocal(file.target); });
export const useFileViewer = () => useContext(Viewer);

// 预览关闭后可返回来源。只有转入编辑或引用到草稿时才收起来源窗口。
export function FilePreviewOrigin({ children, onLeave }: { children: ReactNode; onLeave: () => void }) {
  const view = useFileViewer();
  return <Viewer.Provider value={file => view({ ...file, leaveOrigin: onLeave })}>{children}</Viewer.Provider>;
}

function QuoteSelection({ onQuote, word }: { word?: string; onQuote: (value: string) => void }) {
  const [selected, setText] = useState('');
  const text = word ?? selected;
  const button = useRef<HTMLButtonElement>(null);
  const doc = usePanelDocument();
  useEffect(() => {
    if (word !== undefined) return;
    const update = () => {
      const selection = doc.getSelection();
      const viewer = button.current?.closest('.file-viewer');
      const container = selection?.anchorNode?.parentElement?.closest('[data-quotable]');
      if (!selection?.focusNode || !container || !viewer?.contains(container) || !container.contains(selection.focusNode)) {
        setText('');
        return;
      }
      setText(selection.toString().replace(/^\n+|\n+$/g, ''));
    };
    doc.addEventListener('selectionchange', update);
    return () => doc.removeEventListener('selectionchange', update);
  }, [doc, word]);
  const large = text.length > 8000;
  return <Button size="small" ref={button} type="primary" disabled={!text.trim() || large}
    title={large ? '每次最多引用 8000 个字符' : '选中原文，将文件名和选段放入当前草稿'}
    onMouseDown={event => event.preventDefault()}
    onClick={() => onQuote('\n' + text.split('\n').map(line => '> ' + line).join('\n'))}>
    {large ? '选段过长' : '引用选段'}
  </Button>;
}

interface Bindings {
  projectId?: string;
  conversationId: string | null;
  onDock: (docked: boolean) => void;
  onQuote: (file: WorkspaceFile, excerpt: string) => void;
}

const RevealWorkspace = createContext<() => void>(() => {});
export const useRevealWorkspace = () => useContext(RevealWorkspace);

const ChatBindings = createContext<((bindings: Bindings) => void) | null>(null);
export function useViewerBindings(bindings: Bindings) {
  const update = useContext(ChatBindings);
  const latest = useRef(bindings);
  latest.current = bindings;
  const { conversationId, projectId, onDock } = bindings;
  useLayoutEffect(() => {
    update?.({ conversationId, projectId, onDock, onQuote: (file, text) => latest.current.onQuote(file, text) });
  }, [update, conversationId, projectId, onDock]);
}

// 编辑器宿主先于对话挂载。仅打开文件时不加载聊天组件，转入主界面也不替换编辑器。
export function FileViewer({ children, initialPath }: { children: ReactNode; initialPath?: string | null }) {
  const [bindings, connect] = useState<Bindings>();
  const { conversationId = null, projectId, onDock, onQuote } = bindings ?? {};
  const [standalone, setStandalone] = useState(!!initialPath);
  const { message } = App.useApp();
  const [active, setActive] = useState<OpenFile | null>(null);
  const editors = useEditorWorkspace(initialPath);
  const openFile = editors.openFile;
  const separateInitial = editors.separateInitial;
  const attach = useRef(false);
  useEffect(() => {
    const off = window.electronAPI.on(IPC_DIALOG.OPEN_EDITOR, payload => {
      const request = payload as { file?: string; conversationId?: string };
      if (request.file) return openFile(request.file, standalone);
      if (!attach.current) separateInitial();
      const url = new URL(location.href);
      url.hash = request.conversationId ? new URLSearchParams({ conversationId: request.conversationId }).toString() : '';
      window.history.replaceState(null, '', url.href);
      setStandalone(false);
    });
    window.electronAPI.editorReady?.();
    return off;
  }, [openFile, separateInitial, standalone]);
  const editFile = editors.open;
  const [split, setSplit] = useState(() => {
    try { return localStorage.getItem('delepi.layout.split') !== 'false'; } catch { return false; }
  });
  const changeSplit = (next: boolean) => {
    setSplit(next);
    try { localStorage.setItem('delepi.layout.split', String(next)); } catch { /* 仅本次有效 */ }
  };
  const [wide, setWide] = useState(() => window.innerWidth >= 1040);
  useEffect(() => {
    const update = () => setWide(window.innerWidth >= 1040);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const editing = editors.visible;
  const docked = !standalone && editing && split && wide;
  const reveal = useCallback(() => {
    if (editing && !docked && !standalone) editors.minimize(true);
  }, [editing, docked, standalone, editors.minimize]);
  useLayoutEffect(() => setActive(null), [conversationId]);
  useLayoutEffect(() => { onDock?.(docked); }, [docked, onDock]);
  const latestQuote = useRef(onQuote);
  useLayoutEffect(() => { latestQuote.current = onQuote; }, [onQuote]);
  const quote = useCallback((value: string) => {
    if (!active) return;
    active.leaveOrigin?.();
    latestQuote.current?.(active, value);
    setActive(null);
  }, [active]);
  const open = useCallback((file: OpenFile) => {
    if (file.size && file.size > openFileLimit) return void message.warning(openSizeError);
    if (!file.uploaded && (file.edit || (file.versionSource && ['word', 'sheet', 'pdf', 'image', 'video', 'audio'].includes(fileKind(file.name))))) {
      file.leaveOrigin?.();
      setActive(null);
      const project = file.project;
      editFile(project && project.projectId === projectId && conversationId
        ? { ...file, project: { ...project, conversationId } } : file, file.preview);
    } else setActive(file);
  }, [message, editFile, conversationId, projectId]);
  return <ChatBindings.Provider value={connect}><Viewer.Provider value={open}>
    <DockLayout onDockEditor={() => changeSplit(true)}>
      <div className="workspace-stage" inert={editing && !docked}>
        <EditingFiles.Provider value={editors.files}>
          <ReturnToEditor.Provider value={editors.minimized && editors.panels.length ? () => editors.minimize(false) : undefined}>
            <ViewSection label="编辑区" visible={editing}
              toggle={editors.panels.length ? () => editors.minimize(editing) : undefined}
              windows={editors.tabs.filter(t => t.popup && t.active).map(t => ({
                popup: t.popup!, label: t.file.name, dock: () => editors.move(t),
              }))}>
              <RevealWorkspace.Provider value={reveal}>{!standalone && children}</RevealWorkspace.Provider>
            </ViewSection>
          </ReturnToEditor.Provider>
        </EditingFiles.Provider>
      </div>
      {docked && <PaneDivider pane="editor" />}
      {!!editors.tabs.length && <EditorWorkspace workspace={editors} docked={docked} wide={wide && !standalone}
        standalone={standalone} showChat={() => { attach.current = true; window.electronAPI.openMainWindow(); }}
        renderPreview={(file, panel) => <PreviewWindow file={file} panel={panel} conversationId={null}
          onQuote={onQuote && file.project?.projectId === projectId ? value => onQuote(file, value) : undefined} onClose={panel.close} />}
        onToggle={() => changeSplit(!docked)} />}
      {active && <PreviewWindow file={active} conversationId={conversationId} onQuote={quote}
        onClose={() => setActive(null)} onEdit={() => open({ ...active, edit: true })} />}
    </DockLayout>
  </Viewer.Provider></ChatBindings.Provider>;
}

function PreviewWindow({ file, conversationId, onQuote, onEdit, onClose, panel }: {
  panel?: import('./EditorWorkspace').DocumentPanel;
  file: WorkspaceFile; conversationId: string | null; onQuote?: (excerpt: string) => void;
  onEdit?: () => void; onClose: () => void;
}) {
  const { message, modal } = App.useApp();
  const doc = usePanelDocument();
  const [wordMode, setWordMode] = useState<WordMode>('view');
  const [wordSelection, setWordSelection] = useState('');
  const wordDirty = wordMode === 'dirty' || wordMode === 'saving';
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
      if (!result.readOnly && wordMode === 'view') setCopy(result);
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

  const confirmLeave = useCallback((action: () => void) => {
    if (wordMode === 'saving') return;
    if (wordDirty) {
      modal.confirm({ title: '放弃未保存的修改？', content: file.name, okText: '放弃修改', cancelText: '继续编辑',
        okButtonProps: { danger: true }, autoFocusButton: 'cancel', getContainer: doc.body, onOk: action });
      return;
    }
    action();
  }, [wordMode, wordDirty, file.name, modal, doc]);
  const latest = useRef(confirmLeave);
  latest.current = confirmLeave;
  const send = useRef(onQuote);
  send.current = onQuote;
  const quote = useCallback((value: string) => latest.current(() => send.current?.(value)), []);

  const guard = panel?.guard;
  useLayoutEffect(() => {
    if (!guard) return;
    guard.current = action => { if (!busy) confirmLeave(action); };
    return () => { guard.current = null; };
  }, [guard, busy, confirmLeave]);
  useLayoutEffect(() => { panel?.setDirty(wordDirty || busy); }, [wordDirty, busy, panel?.setDirty]);
  useEffect(() => {
    if (!wordDirty) return;
    const protect = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [wordDirty]);
  const actions = <>
    {onQuote && !copy && ['code','word'].includes(kind) && <QuoteSelection onQuote={quote} word={kind === 'word' ? wordSelection : undefined} />}
    {(kind === 'code' || kind === 'other') && onEdit && !file.uploaded && <Button size="small" onClick={onEdit}>编辑</Button>}
    {!remote && (!panel || kind === 'word' || kind === 'audio' || kind === 'video') && <Button size="small" onClick={() => openLocal(file.target)}>
      {file.uploaded ? '打开附件' : kind === 'sheet' ? '编辑原文件' : '打开原文件'}</Button>}
    {remote && office && !copy && <Button size="small" loading={busy} onClick={editCopy}>
      {kind === 'word' ? '打开本机副本' : '编辑本机副本'}</Button>}
  </>;
  const footer = copy && <div className="office-copy">
    <span title={copy.path}>请先在本机保存并关闭副本，再保存到远端。</span>
    <Button disabled={busy} title={copy.path} onClick={() => openLocal(copy.path)}>打开本机副本</Button>
    <Button type="primary" loading={busy} onClick={() => confirmLeave(saveCopy)}>保存到远端</Button>
  </div>;
  const content = <Suspense fallback={<Spin />}><FilePreview editor={!!panel} visible={panel?.visible ?? true} key={revision} file={file}
    wordMode={wordMode} onWordMode={setWordMode} onWordSelection={onQuote ? setWordSelection : undefined} copyOpen={busy || !!copy}
    onQuote={onQuote ? quote : undefined} conversationId={conversationId} /></Suspense>;
  if (panel) return panel.render(actions, content, footer);
  return <Modal open centered width={kind === 'word' ? 'min(1240px, 94vw)' : 'min(1080px, 92vw)'}
    className={office ? 'file-viewer office-viewer' : 'file-viewer'} onCancel={() => { if (!busy) confirmLeave(onClose); }} closable={!busy} maskClosable={!copy && !busy}
    title={<div className="viewer-title"><span title={file.target}>{file.name}{remote && ' · ' + remote.target.host}</span>
      {actions}</div>} footer={footer ?? null}>
    {content}
  </Modal>;
}
