import {
  createContext, lazy, Suspense, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState,
  type DragEvent, type ReactElement, type RefObject,
} from 'react';
import { Button, Dropdown, Spin } from 'antd';
import { CloseOutlined, EditOutlined, EyeOutlined, SplitCellsOutlined, MergeCellsOutlined } from '@ant-design/icons';
import { displayPath, previewFormat, type PreviewFormat, type WorkspaceFile } from '../lib/workspace-files';
import '../styles/editor-workspace.css';

const TextEditor = lazy(() => import('./TextEditor'));
type Group = 0 | 1;
type Tab = {
  id: string; file: WorkspaceFile; preview?: PreviewFormat; group: Group; active: boolean; dirty: boolean;
  guard: RefObject<((action: () => void) => void) | null>;
};
const dragType = 'application/x-delepi-editor';

function fileKey(file: WorkspaceFile) {
  const ssh = file.remote?.target;
  if (ssh) return JSON.stringify([ssh.username, ssh.host.toLowerCase(), ssh.port, file.target]);
  const path = displayPath(file.target).replaceAll('\\', '/');
  return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
}

// 所有标签留在同一层。换组只改变可见性和排列，保留编辑器实例、选区及撤销记录。
function activate(tabs: Tab[], id: string, to?: Group) {
  const item = tabs.find(t => t.id === id);
  if (!item) return tabs;
  const group = to ?? item.group;
  const next = tabs.map(t => t.id === id ? { ...t, group, active: true }
    : t.group === group && t.active ? { ...t, active: false } : t);
  return normalize(next);
}

function normalize(tabs: Tab[]) {
  if (!tabs.some(t => t.group === 0)) tabs = tabs.map(t => ({ ...t, group: 0 }));
  for (const group of [0, 1]) {
    const members = tabs.filter(t => t.group === group);
    if (members.length && !members.some(t => t.active)) {
      tabs = tabs.map(t => t === members.at(-1) ? { ...t, active: true } : t);
    }
  }
  return tabs;
}

export const EditingFiles = createContext<WorkspaceFile[]>([]);
export const ReturnToEditor = createContext<(() => void) | undefined>(undefined);
export function ResumeEditor() {
  const show = useContext(ReturnToEditor);
  return show && <Button type="text" title="返回编辑器" aria-label="返回编辑器" icon={<EditOutlined />} onClick={show} />;
}

export function useEditorWorkspace() {
  const [tabs, set] = useState<Tab[]>([]);
  const [minimized, minimize] = useState(false);
  const focused = useRef<Group>(0);
  const open = useCallback((file: WorkspaceFile, preview?: PreviewFormat) => {
    const id = fileKey(file);
    const group = focused.current;
    set(prev => {
      // 同一文件切换视图时保留原来的 file 引用，避免重新读取并覆盖草稿。
      if (prev.some(t => t.id === id)) {
        return activate(prev.map(t => t.id === id ? { ...t, preview } : t), id);
      }
      const tab = { id, file, preview, group, active: true, dirty: false, guard: { current: null } };
      return activate([...prev, tab], id);
    });
    minimize(false);
  }, []);
  const close = (tab: Tab) => set(prev => normalize(prev.filter(t => t.id !== tab.id)));
  const files = useMemo(() => tabs.map(t => t.file), [tabs]);
  return { tabs, set, files, focused, open, close, minimize, minimized, visible: !!tabs.length && !minimized };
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
    {tab.active && <button className="editor-preview-toggle" title={label} aria-label={label} onClick={toggle}>
      {icon}
    </button>}
  </>;
}

function TabBar({ item, workspace }: { item: Tab; workspace: Workspace }) {
  const { tabs, set, close } = workspace;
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
              title={place + ' · ' + path + (t.dirty ? ' · 未保存' : '')}
              draggable onDragStart={e => {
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
    <Button type="text" size="small" icon={split ? <MergeCellsOutlined /> : <SplitCellsOutlined />}
      title={action} aria-label={action} onClick={() => set(prev => split
        ? activate(prev.map(t => ({ ...t, group: 0 })), item.id) : activate(prev, item.id, 1))} />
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

export function EditorWorkspace({ workspace, docked, wide, onToggle }: {
  workspace: Workspace; docked: boolean; wide: boolean; onToggle: () => void;
}) {
  const { tabs, set, focused, minimize, minimized } = workspace;
  const [vertical, stack] = useState(false);
  const [drop, hint] = useState<Group>();
  const panel = useRef<HTMLDivElement>(null);
  const split = tabs.some(t => t.group === 1);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect: box }]) => stack(box.width < 780 && box.height > 420));
    observer.observe(panel.current!);
    return () => observer.disconnect();
  }, []);
  function zone(e: DragEvent<HTMLDivElement>): Group {
    const box = e.currentTarget.getBoundingClientRect();
    return (vertical ? e.clientY - box.y > box.height / 2 : e.clientX - box.x > box.width / 2) ? 1 : 0;
  }
  return <div className="editor-workspace" ref={panel} hidden={minimized} data-docked={docked}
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
    {tabs.map(tab => <Suspense key={tab.id} fallback={tab.active && <Spin />}>
      <TextEditor file={tab.file} preview={tab.preview} guard={tab.guard} docked={docked} wide={wide} onToggle={onToggle}
        group={tab.group} visible={tab.active && !minimized} onActivate={() => { focused.current = tab.group; }}
        onMinimize={() => minimize(true)} onClose={() => workspace.close(tab)}
        onDirty={dirty => set(prev => prev.map(t => t.id === tab.id ? { ...t, dirty } : t))}
        heading={tabs.length === 1 && <FileLabel tab={tab} workspace={workspace}>
          <strong title={tab.file.name}>{tab.file.name}</strong>
        </FileLabel>}
        tabs={tabs.length > 1 && tab.active ? <TabBar item={tab} workspace={workspace} /> : null} />
    </Suspense>)}
    {split && <GroupDivider vertical={vertical} />}
  </div>;
}
