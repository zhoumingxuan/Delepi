import { createContext, useContext, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Button, Dropdown } from 'antd';
import { createPortal } from 'react-dom';
import { CloseOutlined, HolderOutlined } from '@ant-design/icons';
import '../styles/dock-layout.css';

const sides = { left: '左侧', right: '右侧', top: '上方', bottom: '下方' };
const labels = { sidebar: '对话导航', inspector: '任务栏', editor: '编辑区', terminal: '终端', uploads: '传输队列' };
export type Pane = keyof typeof labels;
type Side = keyof typeof sides;
type Layout = Record<Pane, Side>;
const defaults: Layout = { sidebar: 'left', inspector: 'right', editor: 'right', terminal: 'bottom', uploads: 'bottom' };
const layoutKey = 'delepi.layout.docks.v1';
const scope = { sidebar: '.workspace-stage', inspector: '.workspace-content', editor: '.workspace-layout', terminal: '.terminal-layout', uploads: '.upload-layout' };

export function paneSize(pane: Pane, vertical: boolean) {
  return {
    variable: '--' + pane + (vertical ? '-height' : '-width'),
    key: 'delepi.layout.' + pane + (vertical ? '.height' : ''),
  };
}

function options(pane: Pane): Side[] {
  return pane === 'sidebar' ? ['left', 'right'] : ['left', 'right', 'top', 'bottom'];
}

function readLayout() {
  const result = { ...defaults };
  try {
    const saved = JSON.parse(localStorage.getItem(layoutKey) || '{}');
    for (const pane of Object.keys(defaults) as Pane[]) {
      if (options(pane).includes(saved?.[pane])) result[pane] = saved[pane];
    }
  } catch { /* 布局损坏时恢复默认位置 */ }
  return result;
}

const Dock = createContext<{ layout: Layout; place: (pane: Pane, side: Side) => void; reset: () => void; status: HTMLDivElement | null }>({
  layout: defaults, place: () => {}, reset: () => {}, status: null,
});

export function WorkspaceStatus({ children }: { children: ReactNode }) {
  const { status } = useContext(Dock);
  return status && createPortal(children, status);
}

export function useResetLayout() { return useContext(Dock).reset; }

export function usePaneSide(pane: Pane) {
  return useContext(Dock).layout[pane];
}

// 面板始终留在同一棵组件树，换位时仅切换布局方向，保留编辑器撤销栈和任务草稿。
export function DockLayout({ children, onDockEditor }: { children: ReactNode; onDockEditor: () => void }) {
  const [layout, setLayout] = useState(readLayout);
  const [status, setStatus] = useState<HTMLDivElement | null>(null);
  function save(next: Layout) {
    setLayout(next);
    try { localStorage.setItem(layoutKey, JSON.stringify(next)); } catch { /* 仅本次有效 */ }
  }
  function place(pane: Pane, side: Side) {
    save({ ...layout, [pane]: side });
    if (pane === 'editor') onDockEditor();
  }
  function reset() {
    for (const pane of Object.keys(defaults) as Pane[]) {
      for (const vertical of [true, false]) {
        const { variable, key } = paneSize(pane, vertical);
        document.documentElement.style.removeProperty(variable);
        try { localStorage.removeItem(key); } catch { /* 仅本次有效 */ }
      }
    }
    save(defaults);
  }
  return <Dock.Provider value={{ layout, place, reset, status }}>
    <div className="workspace-frame" data-mac={/Mac/.test(navigator.platform) || undefined}>
      <div className="workspace-layout" data-sidebar={layout.sidebar} data-inspector={layout.inspector}
        data-editor={layout.editor}>{children}</div>
      <div ref={setStatus} />
    </div>
  </Dock.Provider>;
}

function dropSide(pane: Pane, rect: DOMRect, x: number, y: number) {
  const dx = (x - rect.left) / rect.width;
  const dy = (y - rect.top) / rect.height;
  if (dx < 0 || dx > 1 || dy < 0 || dy > 1) return;
  const distance = { left: dx, right: 1 - dx, top: dy, bottom: 1 - dy };
  const edge = options(pane).sort((a, b) => distance[a] - distance[b])[0];
  return distance[edge] <= .35 ? edge : undefined;
}

export function DockClose({ label, title = label, disabled, onClose }: {
  label: string; title?: string; disabled?: boolean; onClose: () => void;
}) {
  return <Button type="text" size="small" className="dock-close" icon={<CloseOutlined />}
    aria-label={label} title={title} disabled={disabled} onClick={onClose} />;
}

export function DockTitle({ pane, label = labels[pane], children, className = '', disabled = false }: {
  pane: Pane; label?: string; children: ReactNode; className?: string; disabled?: boolean;
}) {
  const { layout, place, reset } = useContext(Dock);
  const [preview, setPreview] = useState<{ side?: Side; rect: DOMRect }>();
  const stop = useRef<() => void>(undefined);
  const dragged = useRef(false);
  useEffect(() => () => stop.current?.(), [disabled]);

  function start(e: PointerEvent<HTMLDivElement>) {
    dragged.current = false;
    if (disabled || e.button !== 0 || !e.isPrimary ||
        (e.target as Element).closest('button:not(.dock-grip),input,a,[role=menu]')) return;
    const frame = e.currentTarget.closest(scope[pane]);
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    const handle = e.target as Element;
    const { clientX, clientY, pointerId } = e;
    const controller = new AbortController();
    const signal = controller.signal;
    function cancel() {
      controller.abort();
      stop.current = undefined;
      setPreview(undefined);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    }
    stop.current = cancel;
    window.addEventListener('pointermove', event => {
      if (event.pointerId !== pointerId) return;
      if (!dragged.current && Math.hypot(event.clientX - clientX, event.clientY - clientY) < 6) return;
      if (!dragged.current) handle.setPointerCapture(pointerId);
      dragged.current = true;
      const side = dropSide(pane, rect, event.clientX, event.clientY);
      setPreview(prev => prev && prev.side === side ? prev : { side, rect });
    }, { signal });
    window.addEventListener('pointerup', event => {
      if (event.pointerId !== pointerId) return;
      cancel();
      const side = dropSide(pane, rect, event.clientX, event.clientY);
      if (dragged.current && side) place(pane, side);
    }, { signal });
    window.addEventListener('pointercancel', cancel, { signal });
    window.addEventListener('blur', cancel, { signal });
    window.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }, { capture: true, signal });
  }

  return <div className={className + (disabled ? '' : ' dock-title')} onPointerDown={start}
    onClickCapture={e => {
      if (dragged.current && e.detail) { e.preventDefault(); e.stopPropagation(); }
      dragged.current = false;
    }}>
    {!disabled && <Dropdown trigger={['click']} menu={{
      selectable: true, selectedKeys: [layout[pane]],
      items: [...options(pane).map(side => ({ key: side, label: '停靠到' + sides[side] })),
        { type: 'divider' }, { key: 'reset', label: '恢复默认布局' }],
      onClick: ({ key }) => key === 'reset' ? reset() : place(pane, key as Side),
    }}>
      <Button className="dock-grip" type="text" size="small" icon={<HolderOutlined />}
        title="拖动标题调整布局，点击选择位置" aria-label={label + '布局'} />
    </Dropdown>}
    {children}
    {preview && createPortal(<div className="dock-preview" data-side={preview.side} style={{
      left: preview.rect.left, top: preview.rect.top, width: preview.rect.width, height: preview.rect.height,
    }}>
      <div><span>{preview.side ? '停靠到' + sides[preview.side] : '拖到边缘停靠'}</span></div>
    </div>, document.body)}
  </div>;
}
