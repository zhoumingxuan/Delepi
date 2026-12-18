import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from 'antd';
import { CloseOutlined, MinusOutlined, UpOutlined } from '@ant-design/icons';
import type { ProjectSsh } from '@shared/project-ssh';
import { DockTitle, usePaneSide } from './DockLayout';
import { PaneDivider } from './PaneDivider';
import { PanelWindow, WindowButton } from './PanelWindow';
import '../styles/terminal.css';

const TerminalView = lazy(() => import('./TerminalView'));
type Tab = { id: string; target: ProjectSsh; label: string; popup?: Window };

export function useTerminals(target?: ProjectSsh) {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, select] = useState('');
  const [collapsed, collapse] = useState(false);
  const counter = useRef(0);
  function open() {
    if (!target) return;
    const id = crypto.randomUUID();
    const address = target.username + '@' + target.host + (target.port === 22 ? '' : ':' + target.port);
    const label = address + ' · ' + ++counter.current;
    setTabs(items => [...items, { id, label, target }]);
    select(id);
    collapse(false);
  }
  function move(tab: Tab, popup?: Window) {
    setTabs(items => items.map(item => item.id === tab.id ? { ...item, popup } : item));
    if (!popup) { select(tab.id); collapse(false); }
  }
  const close = (tab: Tab) => setTabs(items => items.filter(t => t.id !== tab.id));
  return { tabs, active, select, collapsed, collapse, open: target ? open : undefined, move, close };
}

export function TerminalWorkspace({ workspace, children }: {
  workspace: ReturnType<typeof useTerminals>; children: ReactNode;
}) {
  const { tabs, active, select, collapsed, collapse, close, move } = workspace;
  const docked = tabs.filter(t => !t.popup);
  const current = docked.find(t => t.id === active) ?? docked.at(-1);
  const selected = useRef<HTMLButtonElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const preferred = usePaneSide('terminal');
  const [narrow, setNarrow] = useState(false);
  const sideways = !!current && (preferred === 'left' || preferred === 'right');
  useLayoutEffect(() => {
    if (!sideways) return;
    const node = layout.current!;
    const measure = () => setNarrow(node.clientWidth < 820);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [sideways]);
  const side = collapsed || (sideways && narrow) ? 'bottom' : preferred;
  useEffect(() => { selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [current?.id]);
  const toggle = collapsed ? '展开终端' : '收起终端';
  return <div className="terminal-layout" data-terminal={side} ref={layout}>
    {children}
    {current && !collapsed && <PaneDivider pane="terminal" side={side} />}
    {!!tabs.length && <aside className="terminal-panel" aria-label="远端终端" hidden={!current} data-collapsed={collapsed}>
      {current && <DockTitle pane="terminal" className="terminal-heading">
        <div role="tablist" aria-label="终端列表">
          {docked.map(tab => <button key={tab.id} role="tab" aria-selected={tab === current}
            ref={tab === current ? selected : undefined} title={tab.label + ' · ' + tab.target.directory}
            onClick={() => { select(tab.id); collapse(false); }}>{tab.label}</button>)}
        </div>
        <Button type="text" size="small" title={toggle} aria-label={toggle} onClick={() => collapse(!collapsed)}
          icon={collapsed ? <UpOutlined /> : <MinusOutlined />} />
        <WindowButton label={current.label} move={popup => move(current, popup)} />
        <Button type="text" size="small" icon={<CloseOutlined />} title="关闭终端" aria-label="关闭终端"
          onClick={() => close(current)} />
      </DockTitle>}
      {tabs.map(tab => <PanelWindow key={tab.id} popup={tab.popup} onWindowClose={() => close(tab)}>
        <Suspense fallback={null}>
          <TerminalView id={tab.id} target={tab.target} visible={!!tab.popup || (!collapsed && tab === current)}
            restore={tab.popup && <WindowButton popup={tab.popup} label={tab.label} move={() => move(tab)} />} />
        </Suspense>
      </PanelWindow>)}
    </aside>}
  </div>;
}
