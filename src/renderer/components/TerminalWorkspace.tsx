import { lazy, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from 'antd';
import { MinusOutlined, UpOutlined } from '@ant-design/icons';
import type { ProjectSsh } from '@shared/project-ssh';
import { DockClose, DockTitle, usePaneSide } from './DockLayout';
import { PaneDivider } from './PaneDivider';
import { ViewSection } from './WorkspaceViews';
import { PanelWindow, WindowButton } from './PanelWindow';
import '../styles/terminal.css';

const TerminalView = lazy(() => import('./TerminalView'));
type Tab = { id: string; target: ProjectSsh; address: string; number: number; popup?: Window };
const label = (tab: Tab) => tab.address + ' · ' + tab.number;

export function useTerminals(target?: ProjectSsh) {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, select] = useState('');
  const [hidden, hide] = useState(false);
  const [collapsed, collapse] = useState(false);
  const counter = useRef(0);
  function open() {
    if (!target) return;
    hide(false);
    const id = crypto.randomUUID();
    const address = target.username + '@' + target.host + (target.port === 22 ? '' : ':' + target.port);
    const number = ++counter.current;
    setTabs(items => [...items, { id, address, number, target }]);
    select(id);
    collapse(false);
  }
  function move(tab: Tab, popup?: Window) {
    setTabs(items => items.map(item => item.id === tab.id ? { ...item, popup } : item));
    if (!popup) { select(tab.id); collapse(false); hide(false); }
  }
  const close = (tab: Tab) => setTabs(items => items.filter(t => t.id !== tab.id));
  return { tabs, active, select, hidden, hide, collapsed, collapse, open: target ? open : undefined, move, close };
}

export function TerminalWorkspace({ workspace, children }: {
  workspace: ReturnType<typeof useTerminals>; children: ReactNode;
}) {
  const { tabs, active, select, hidden, hide, collapsed, collapse, close, move } = workspace;
  const docked = tabs.filter(t => !t.popup);
  const current = docked.find(t => t.id === active) ?? docked.at(-1);
  const selected = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const preferred = usePaneSide('terminal');
  const [narrow, setNarrow] = useState(false);
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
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
  useLayoutEffect(() => {
    const tab = selected.current;
    if (!tab) return;
    const observer = new ResizeObserver(() => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    observer.observe(tab.parentElement!);
    return () => observer.disconnect();
  }, [current?.id]);
  const toggle = collapsed ? '展开终端' : '收起终端';
  return <div className="terminal-layout" data-terminal={side} ref={layout}>
    <ViewSection label="终端" visible={!!current && !hidden && !collapsed}
      toggle={current ? () => { hide(!hidden && !collapsed); collapse(false); } : workspace.open}
      windows={tabs.filter(t => t.popup).map(t => ({ popup: t.popup!, label: label(t), dock: () => move(t) }))}>
      {children}
    </ViewSection>
    {current && !hidden && !collapsed && <PaneDivider pane="terminal" side={side} />}
    {!!tabs.length && <aside className="terminal-panel" aria-label="远端终端" hidden={!current || hidden} data-collapsed={collapsed}>
      {current && <DockTitle pane="terminal" className="terminal-heading">
        <div role="tablist" aria-label="终端列表" onWheel={e => {
          if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
        }}>
          {docked.map(tab => <div key={tab.id} className="terminal-tab" ref={tab === current ? selected : undefined}>
            <button role="tab" aria-selected={tab === current} title={label(tab) + ' · ' + tab.target.directory}
              onClick={() => { select(tab.id); collapse(false); }}><span>{tab.address}</span> · {tab.number}</button>
            {tab === current && <DockClose label="关闭终端" title={'关闭终端 · ' + label(tab)} onClose={() => close(tab)} />}
          </div>)}
        </div>
        {!collapsed && <div className="terminal-actions" ref={setTools} />}
        <Button type="text" size="small" title={toggle} aria-label={toggle} onClick={() => collapse(!collapsed)}
          icon={collapsed ? <UpOutlined /> : <MinusOutlined />} />
        <WindowButton label={label(current)} move={popup => move(current, popup)} />
      </DockTitle>}
      {tabs.map(tab => <PanelWindow key={tab.id} popup={tab.popup} onWindowClose={() => close(tab)}>
        <Suspense fallback={null}>
          <TerminalView id={tab.id} target={tab.target} visible={!!tab.popup || (!hidden && !collapsed && tab === current)}
            tools={tab === current && !collapsed ? tools : null}
            restore={tab.popup && <WindowButton popup={tab.popup} label={label(tab)} move={() => move(tab)} />} />
        </Suspense>
      </PanelWindow>)}
    </aside>}
  </div>;
}
