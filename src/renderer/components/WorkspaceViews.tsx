import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { Button, Dropdown, type MenuProps } from 'antd';
import { CheckOutlined, ExportOutlined, LayoutOutlined, MoonOutlined, SunOutlined } from '@ant-design/icons';
import { useAppearance } from './Appearance';
import { useResetLayout } from './DockLayout';

type Section = {
  label: string; visible: boolean; toggle?: () => void;
  windows?: { popup: Window; label: string; dock: () => void }[];
};
const Views = createContext<Section[]>([]);
export function ViewSection({ children, ...section }: Section & { children: ReactNode }) {
  const parent = useContext(Views);
  return <Views.Provider value={[...parent, section]}>{children}</Views.Provider>;
}

const hidden = new WeakSet<Window>();
const listeners = new Set<() => void>();
let revision = 0;
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function showPanel(popup: Window, visible = true) {
  if (popup.closed) return;
  window.electronAPI.panelVisibility(popup.name, visible);
  if (visible) hidden.delete(popup);
  else hidden.add(popup);
  revision++;
  listeners.forEach(fn => fn());
}

export function ViewMenu({ sidebar, tasks, assistant, onModel, onSearch, canSearch }: {
  sidebar: Section; tasks: Section; assistant: Section; onModel: () => void; onSearch: () => void; canSearch: boolean;
}) {
  const sections = useContext(Views);
  const { theme, change } = useAppearance();
  const reset = useResetLayout();
  useSyncExternalStore(subscribe, () => revision);
  const windows = sections.flatMap(section => section.windows ?? []);
  const items: MenuProps['items'] = [
    { key: 'search-project', label: '在项目中查找', extra: /Mac/.test(navigator.platform) ? '⇧⌘F' : 'Ctrl+Shift+F',
      disabled: !canSearch, onClick: onSearch },
    { key: 'views', type: 'group', label: '显示面板', children:
      [sidebar, ...sections, tasks, assistant].map(section => ({
        key: section.label, label: section.label, disabled: !section.toggle,
        icon: section.visible ? <CheckOutlined /> : <span className="view-placeholder" />, onClick: section.toggle,
      })) },
    ...windows.map(({ popup, label, dock }) => ({
      key: popup.name, icon: <ExportOutlined />, label: <span className="view-window" title={label}>{label}</span>,
      extra: hidden.has(popup) ? '已隐藏' : '独立窗口',
      children: [
        { key: popup.name + '-show', label: '显示并聚焦', onClick: () => showPanel(popup) },
        { key: popup.name + '-hide', label: '隐藏窗口', disabled: hidden.has(popup), onClick: () => showPanel(popup, false) },
        { key: popup.name + '-return', label: '放回主窗口', onClick: dock },
      ],
    })),
    { type: 'divider' },
    { key: 'model', label: '模型设置', onClick: onModel },
    { key: 'appearance', label: '外观', icon: theme === 'dark' ? <MoonOutlined /> : <SunOutlined />,
      extra: theme === 'dark' ? '深色' : '浅色', children: [
        { key: 'light', label: '浅色', icon: <SunOutlined />, onClick: () => change('light') },
        { key: 'dark', label: '深色', icon: <MoonOutlined />, onClick: () => change('dark') },
      ] },
    { key: 'reset', label: '恢复默认布局', onClick: reset },
  ];
  return <Dropdown trigger={['click']} menu={{ items }} classNames={{ root: 'workspace-views' }}>
    <Button type="text" icon={<LayoutOutlined />} title="视图与布局" aria-label="视图与布局"><span className="view-label">视图</span></Button>
  </Dropdown>;
}
