import { targetKey, projectDirectory } from '@shared/project-ssh';
import { AssistantContext, createAssistantSession } from '../lib/smart-edit-origin';
import {
  createContext, lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState,
  type DragEvent, type ReactElement, type ReactNode, type RefObject,
} from 'react';
import { Button, Dropdown, Spin } from 'antd';
import { CloseOutlined, EditOutlined, EyeOutlined, SplitCellsOutlined, MergeCellsOutlined, ImportOutlined, HolderOutlined, MinusOutlined, LayoutOutlined, ExpandOutlined } from '@ant-design/icons';
import { createEditingFiles } from '../lib/editing-files';
import { displayPath, fileKind, previewFormat, type PreviewFormat, type WorkspaceFile } from '../lib/workspace-files';
import '../styles/editor-workspace.css';
import { PanelWindow, WindowButton, separateWindow } from './PanelWindow';

const TextEditor = lazy(() => import('./TextEditor'));
type Group = 0 | 1;
type Tab = {
  popup?: Window;
  assistant?: ReturnType<typeof createAssistantSession>;
  id: string; file: WorkspaceFile; preview?: PreviewFormat; group: Group; active: boolean; dirty: boolean;
  guard: RefObject<((action: () => void) => void) | null>;
};
export type DocumentPanel = {
  guard: Tab['guard'];
  close: () => void;
  setDirty: (dirty: boolean) => void;
  render: (actions: ReactNode, content: ReactNode, footer: ReactNode) => ReactNode;
};
const dragType = 'application/x-delepi-editor';

function scope(file: WorkspaceFile) {
  const project = file.project;
  return project?.projectId ? JSON.stringify([project.projectId, targetKey(project), projectDirectory(project)]) : '';
}
function fileKey(file: WorkspaceFile) {
  return JSON.stringify([scope(file), locationKey(file)]);
}
function locationKey(file: WorkspaceFile) {
  const ssh = file.remote?.target;
  if (ssh) return JSON.stringify([ssh.username, ssh.host.toLowerCase(), ssh.port, file.target]);
  const path = displayPath(file.target).replaceAll('\\', '/');
  return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
}

// 所有标签留在同一层。换组只改变可见性和排列，保留编辑器实例、选区及撤销记录。
function activate(tabs: Tab[], id: string, to?: Group) {
  const item = tabs.find(t => t.id === id);
  if (!item || (item.popup && to !== undefined)) return tabs;
  const group = to ?? item.group;
  const next = tabs.map(t => t.id === id ? { ...t, group, active: true }
    : t.popup === item.popup && t.group === group && t.active ? { ...t, active: false } : t);
  return normalize(next);
}

function normalize(tabs: Tab[]) {
  if (!tabs.some(t => !t.popup && t.group === 0)) tabs = tabs.map(t => ({ ...t, group: 0 }));
  for (const group of [0, 1]) {
    const members = tabs.filter(t => !t.popup && t.group === group);
    if (members.length && !members.some(t => t.active)) {
      tabs = tabs.map(t => t === members.at(-1) ? { ...t, active: true } : t);
    }
  }
  const active = new Set(tabs.filter(t => t.active).map(t => t.popup));
  for (const t of tabs) {
    if (t.popup && !active.has(t.popup)) {
      active.add(t.popup);
      tabs = tabs.map(item => item === t ? { ...item, active: true } : item);
    }
  }
  return tabs;
}

export const ReturnToEditor = createContext<(() => void) | undefined>(undefined);
export function ResumeEditor() {
  const show = useContext(ReturnToEditor);
  return show && <Button type="text" title="返回编辑器" aria-label="返回编辑器" icon={<EditOutlined />} onClick={show} />;
}

function fileAt(target: string): WorkspaceFile {
  return { target, name: target.slice(target.lastIndexOf(target.startsWith('/') ? '/' : '\\') + 1) };
}
function newTab(file: WorkspaceFile, group: Group, preview?: PreviewFormat): Tab {
  return { id: fileKey(file), file, preview, group, active: true, dirty: false, guard: { current: null } };
}

export function useEditorWorkspace(initialPath?: string | null) {
  const [tabs, render] = useState<Tab[]>(() => initialPath ? [newTab(fileAt(initialPath), 0)] : []);
  const panels = tabs.filter(tab => !tab.popup);
  const current = useRef(tabs);
  const openFiles = useCallback((id: string) => current.current
    .filter(tab => tab.assistant?.id === id)
    .map(({ file, active }) => ({ path: file.remote?.relative ?? file.target, visible: active })), []);
  const set = useCallback((update: (prev: Tab[]) => Tab[]) => {
    const prev = current.current;
    const next = update(prev);
    if (prev === next) return;
    current.current = next;
    const retained = new Set(next.map(t => t.assistant));
    for (const session of new Set(prev.map(t => t.assistant))) {
      if (session && !retained.has(session)) session.close();
    }
    render(next);
  }, []);
  useLayoutEffect(() => () => {
    for (const session of new Set(current.current.map(t => t.assistant))) session?.close();
  }, []);
  useEffect(() => {
    function reset() {
      for (const session of new Set(current.current.map(t => t.assistant))) session?.newConversation();
    }
    window.addEventListener('smart-edit-configured', reset);
    return () => window.removeEventListener('smart-edit-configured', reset);
  }, []);
  const [minimized, minimize] = useState(false);
  const focused = useRef<Group>(0);
  const open = useCallback((file: WorkspaceFile, preview?: PreviewFormat) => {
    const id = fileKey(file);
    const tabs = current.current;
    const match = tabs.find(t => t.id === id);
    if (match) {
      if (match.popup) match.popup.focus();
      else minimize(false);
      set(prev => activate(prev.map(t => t.id === id && t.preview !== preview ? { ...t, preview } : t), id));
      return;
    }
    // 同一路径在不同项目中有独立的文档、窗口和问答上下文。
    const dock = tabs.find(t => !t.popup);
    const key = scope(file);
    const another = dock && scope(dock.file) !== key;
    const owner = another ? tabs.find(t => t.popup && !t.popup.closed && scope(t.file) === key) : dock;
    const popup = another ? owner?.popup ?? separateWindow(file.name, true) : undefined;
    if (another && !popup) return;
    const tab = newTab(file, popup ? 0 : focused.current, preview);
    tab.popup = popup;
    tab.assistant = owner?.assistant ?? (file.project?.projectId ? createAssistantSession(file.project, openFiles) : undefined);
    set(prev => activate([...prev, tab], id));
    if (popup) popup.focus();
    else minimize(false);
  }, [set, openFiles]);
  const openFile = useCallback((path: string, standalone: boolean) => {
    const file = fileAt(path);
    const id = fileKey(file);
    const existing = current.current.find(tab => tab.id === id);
    if (existing?.popup && !existing.popup.closed) return existing.popup.focus();
    if (standalone && existing?.active) {
      window.electronAPI.showWorkspace?.();
      return;
    }
    const popup = separateWindow(file.name, true);
    if (!popup) return;
    set(prev => {
      const match = prev.find(t => t.id === id);
      const item = match ?? newTab(file, focused.current);
      return normalize([...prev.filter(t => t.id !== id), { ...item, popup, active: false }]);
    });
  }, [set]);
  const separateInitial = useCallback(() => {
    const tab = current.current.find(t => !t.popup && t.active);
    if (!tab) return;
    const popup = separateWindow(tab.file.name, true);
    if (popup) set(prev => normalize(prev.map(t => t === tab ? { ...t, active: false, popup } : t)));
  }, [set]);
  const close = (tab: Tab) => set(prev => normalize(prev.filter(t => t.id !== tab.id)));
  const [files] = useState(createEditingFiles);
  useLayoutEffect(() => { files.update(tabs); }, [files, tabs]);
  const move = useCallback((tab: Tab, popup?: Window) => {
    const tabs = current.current;
    const dock = tabs.find(t => !t.popup);
    if (!popup && dock && scope(dock.file) !== scope(tab.file)) return;
    const shared = tabs.some(t => t !== tab && t.popup === tab.popup && t.id !== tab.id);
    const assistant = !popup && dock ? dock.assistant : shared && tab.file.project
      ? createAssistantSession(tab.file.project, openFiles) : tab.assistant;
    set(prev => {
      const next = prev.map(t => t.id === tab.id ? { ...t, popup, assistant, group: 0 as const, active: false } : t);
      return popup ? normalize(next) : activate(next, tab.id);
    });
    if (!popup) {
      minimize(false);
      window.electronAPI.showWorkspace?.();
    }
  }, [set, openFiles]);
  return { tabs, panels, set, files, focused, open, openFile, separateInitial, close, move, minimize, minimized, visible: !!panels.length && !minimized };
}

type Workspace = ReturnType<typeof useEditorWorkspace>;
function FileLabel({ tab, workspace, children }: { tab: Tab; workspace: Workspace; children: ReactElement }) {
  const format = previewFormat(tab.file.name);
  if (!format) return children;
  const label = tab.preview ? '返回编辑' : '预览';
  const icon = tab.preview ? <EditOutlined /> : <EyeOutlined />;
  const toggle = () => workspace.open(tab.file, tab.preview ? undefined : format);
  return <>
    <Dropdown trigger={['contextMenu']} menu={{ items: [{ key: 'preview', label, icon }], onClick: toggle }}>
      {children}
    </Dropdown>
    {(tab.active || tab.popup) && <button className="editor-preview-toggle" title={label} aria-label={label} onClick={toggle}>
      {icon}
    </button>}
  </>;
}

function TabBar({ item, workspace }: { item: Tab; workspace: Workspace }) {
  const { set, close } = workspace;
  const tabs = item.popup ? workspace.tabs.filter(t => t.popup === item.popup) : workspace.panels;
  const current = useRef<HTMLDivElement>(null);
  const members = tabs.filter(t => t.group === item.group);
  const split = members.length !== tabs.length;
  const action = split ? '合并编辑窗口' : '分开显示';
  useLayoutEffect(() => { current.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [item.id, split]);
  return <div className="editor-tabs">
    <div role="tablist" aria-label="打开的文件" onWheel={e => {
      if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
    }}>
      {members.map(t => {
        const remote = t.file.remote?.target;
        const path = displayPath(t.file.target);
        const same = tabs.some(other => other.id !== t.id && other.file.name === t.file.name);
        const place = remote ? remote.username + '@' + remote.host + ':' + remote.port : '本机';
        const parent = path.split(/[\\/]/).at(-2);
        return <div key={t.id} className="editor-tab" data-active={t.active} data-dirty={t.dirty}
          ref={t.active ? current : undefined}>
          <FileLabel tab={t} workspace={workspace}>
            <button role="tab" aria-selected={t.active} aria-label={t.file.name + (same ? ' · ' + place + ' ' + path : '')}
              aria-description={t.dirty ? '未保存' : undefined}
              title={place + ' · ' + path + (t.dirty ? ' · 未保存' : '')}
              draggable={!item.popup} onDragStart={e => {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData(dragType, t.id);
              }}
              onClick={() => set(prev => activate(prev, t.id))}
              onKeyDown={e => {
                if (!['ArrowRight','ArrowLeft'].includes(e.key)) return;
                e.preventDefault();
                const index = (members.indexOf(t) + (e.key === 'ArrowRight' ? 1 : -1) + members.length) % members.length;
                set(prev => activate(prev, members[index].id));
              }}>
              {t.file.name}{same && <small> · {remote ? remote.host : '本机'}{parent ? '/' + parent : ''}</small>}
            </button>
          </FileLabel>
          <button className="tab-close" aria-label={'关闭 ' + t.file.name} onClick={() => t.guard.current?.(() => close(t))}>
            <CloseOutlined />
          </button>
        </div>;
      })}
    </div>
    {!item.popup && <Button type="text" size="small" icon={split ? <MergeCellsOutlined /> : <SplitCellsOutlined />}
      title={action} aria-label={action} onClick={() => set(prev => split
        ? activate(prev.map(t => t.popup ? t : ({ ...t, group: 0 })), item.id) : activate(prev, item.id, 1))} />}
  </div>;
}

function GroupDivider({ vertical }: { vertical: boolean }) {
  const [ratio, resize] = useState(50);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current?.parentElement;
    panel?.style.setProperty('--group-size', ratio + '%');
    return () => { panel?.style.removeProperty('--group-size'); };
  }, [ratio]);
  const change = (n: number) => resize(Math.min(65, Math.max(35, Math.round(n))));
  return <div role="separator" aria-label="编辑窗口分隔条" className="editor-divider" ref={ref}
    aria-orientation={vertical ? 'horizontal' : 'vertical'} tabIndex={0}
    aria-valuenow={ratio} aria-valuemin={35} aria-valuemax={65} onDoubleClick={() => resize(50)}
    onKeyDown={e => {
      if (e.key === (vertical ? 'ArrowUp' : 'ArrowLeft')) change(ratio - 5);
      else if (e.key === (vertical ? 'ArrowDown' : 'ArrowRight')) change(ratio + 5);
      else return;
      e.preventDefault();
    }}
    onPointerDown={e => { if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId); }}
    onPointerMove={e => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const box = e.currentTarget.parentElement!.getBoundingClientRect();
      change(100 * (vertical ? (e.clientY - box.y) / box.height : (e.clientX - box.x) / box.width));
    }} />;
}

export function EditorWorkspace({ workspace, docked, wide, onToggle, standalone, showChat, renderPreview }: {
  workspace: Workspace; docked: boolean; wide: boolean; onToggle: () => void;
  standalone: boolean; showChat: () => void;
  renderPreview: (file: WorkspaceFile, panel: DocumentPanel) => ReactNode;
}) {
  const { tabs, panels, set, focused, minimize, minimized } = workspace;
  const [returning, setReturning] = useState<Tab>();
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    if (!returning) return;
    function enter(event: globalThis.DragEvent) {
      if (!event.dataTransfer) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      setOver(true);
    }
    function leave(event: globalThis.DragEvent) {
      if (!event.relatedTarget) setOver(false);
    }
    function putBack(event: globalThis.DragEvent) {
      enter(event);
      setOver(false);
      setReturning(undefined);
      if (standalone) showChat();
      if (returning) workspace.move(returning);
      window.focus();
    }
    window.addEventListener('dragover', enter, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', putBack, true);
    return () => {
      window.removeEventListener('dragover', enter, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', putBack, true);
    };
  }, [returning, workspace.move, standalone, showChat]);
  const [vertical, stack] = useState(false);
  const [drop, hint] = useState<Group>();
  const panel = useRef<HTMLDivElement>(null);
  const split = panels.some(t => t.group === 1);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect: box }]) => stack(box.width < 780 && box.height > 420));
    observer.observe(panel.current!);
    return () => observer.disconnect();
  }, []);
  function zone(e: DragEvent<HTMLDivElement>): Group {
    const box = e.currentTarget.getBoundingClientRect();
    return (vertical ? e.clientY - box.y > box.height / 2 : e.clientX - box.x > box.width / 2) ? 1 : 0;
  }
  function body(tab: Tab) {
    const surface = standalone && !tab.popup;
    const canReturn = !panels.length || scope(tab.file) === scope(panels[0].file);
    const multiple = tab.popup ? tabs.some(t => t !== tab && t.popup === tab.popup) : panels.length > 1;
    const heading = !multiple && <>
      <FileLabel tab={tab} workspace={workspace}>
        <strong title={tab.popup && canReturn ? '拖回主窗口' : tab.file.target} draggable={!!tab.popup && canReturn}
          onDragStart={event => {
            if (!tab.popup || !canReturn) return;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-delepi-return', 'editor');
            setReturning(tab);
          }} onDragEnd={() => { setOver(false); setReturning(undefined); }}>
          {tab.popup && canReturn && <HolderOutlined />}{tab.file.name}
        </strong>
      </FileLabel>
      <span className="editor-file-dirty" aria-hidden={!tab.dirty} role="img" aria-label="未保存" title="未保存" />
    </>;
    const controls = surface
      ? <Button type="text" size="small" title="在主窗口中打开" aria-label="在主窗口中打开"
          icon={<ImportOutlined />} onClick={showChat} />
      : canReturn && <WindowButton editor popup={tab.popup} label={tab.file.name} move={popup => {
          if (!popup && standalone) showChat();
          workspace.move(tab, popup);
        }} />;
    const bar = multiple && tab.active ? <TabBar item={tab} workspace={workspace} /> : null;
    const visible = tab.active && (!!tab.popup || !minimized);
    const close = () => workspace.close(tab);
    const onDirty = (dirty: boolean) => set(prev => prev.some(t => t.id === tab.id && t.dirty !== dirty)
      ? prev.map(t => t.id === tab.id ? { ...t, dirty } : t) : prev);
    const kind = fileKind(tab.file.name);
    if (kind !== 'code' && kind !== 'other') return renderPreview(tab.file, {
      close, guard: tab.guard, setDirty: onDirty,
      render: (actions, content, footer) =>
        <section className={'text-editor file-viewer document-editor' + (kind === 'word' || kind === 'sheet' ? ' office-viewer' : '')}
          hidden={!visible} data-group={tab.group} data-docked={!tab.popup && docked}>
          <div className="editor-heading">{heading}<span className="editor-heading-spacer" />{actions}
            {!tab.popup && !standalone && <Button type="text" aria-label={wide ? (docked ? '放大编辑区' : '与对话并排') : '收起编辑器'}
              icon={!wide ? <MinusOutlined /> : docked ? <ExpandOutlined /> : <LayoutOutlined />}
              onClick={wide ? onToggle : () => minimize(true)} />}
            {controls}
            {!surface && <Button type="text" icon={<CloseOutlined />} aria-label="关闭编辑器"
              onClick={() => tab.guard.current?.(close)} />}
          </div>{bar}{content}{footer}
        </section>,
    });
    return <TextEditor file={tab.file} preview={tab.preview} guard={tab.guard} docked={!tab.popup && docked}
      wide={!tab.popup && wide} onToggle={onToggle} windowButton={controls} group={tab.group} visible={visible}
      onActivate={() => { if (!tab.popup) focused.current = tab.group; }}
      onMinimize={tab.popup || surface ? undefined : () => minimize(true)} onClose={surface ? undefined : close}
      onDirty={onDirty} heading={heading} tabs={bar} />;
  }

  return <>
    {over && <div className="editor-return" role="status">松开以放回主窗口</div>}
    <div className="editor-workspace" ref={panel} hidden={!workspace.visible} data-docked={docked}
    data-vertical={vertical} data-split={split} data-drop={drop} onDragEnd={() => hint(undefined)}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) hint(undefined); }}
    onDragOver={e => {
      if (!e.dataTransfer.types.includes(dragType)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      hint(zone(e));
    }} onDrop={e => {
      const id = e.dataTransfer.getData(dragType);
      if (!id) return;
      e.preventDefault();
      hint(undefined);
      const group = zone(e);
      set(prev => activate(prev, id, group));
    }}>
    {tabs.map(tab => <PanelWindow key={tab.id} popup={tab.popup}
      onWindowClose={() => workspace.close(tab)} onBeforeClose={tab.dirty ? () => tab.guard.current?.(() => workspace.close(tab)) : undefined}>
      <AssistantContext.Provider value={tab.active && (tab.popup || !minimized) ? tab.assistant : null}>
      <Suspense fallback={tab.active && <Spin />}>{body(tab)}</Suspense>
      </AssistantContext.Provider>
    </PanelWindow>)}
    {split && <GroupDivider vertical={vertical} />}
  </div></>;
}
