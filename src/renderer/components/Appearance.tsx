import { createContext, useContext, useLayoutEffect, useState } from 'react';
import { Segmented } from 'antd';
import { MoonOutlined, SunOutlined } from '@ant-design/icons';
import '../styles/appearance.css';

type Mode = 'light' | 'dark';
// Ant Design 与工作区（含独立窗口）共用色值。文字与同色系的实心控件分开取色。
export const themeColors = {
  light: {
    text: '#17233c', secondary: '#53647d', muted: '#63718a', placeholder: '#68758a',
    surface: '#ffffff', layer: '#f6f8fb', elevated: '#ffffff', line: '#e2e7ee', border: '#c3cddd',
    primary: '#166ade', blue: '#155bb8', success: '#087766', danger: '#bc342e', warning: '#865207',
    focus: '#1c65c4', 'row-hover': '#eef4fb', 'row-selected': '#dcecff',
    disabled: '#818da0', 'disabled-bg': '#eef1f5',
  },
  dark: {
    text: '#e1e8f3', secondary: '#adbbd0', muted: '#9eafc8', placeholder: '#9caec6',
    surface: '#151c27', layer: '#1c2635', elevated: '#202b3b', line: '#303e52', border: '#536681',
    primary: '#629cff', blue: '#9bc5ff', success: '#69d6c4', danger: '#ff999c', warning: '#ffce90',
    focus: '#91c2ff', 'row-hover': '#29374b', 'row-selected': '#23466d',
    disabled: '#8292aa', 'disabled-bg': '#283343',
  },
};

export function applyDocumentTheme(doc: Document, mode: Mode) {
  const root = doc.documentElement;
  root.dataset.theme = mode;
  for (const [name, color] of Object.entries(themeColors[mode])) {
    root.style.setProperty('--' + name, color);
  }
}

const key = 'delepi.appearance.theme';
export const Appearance = createContext<{ theme: Mode; change: (value: Mode) => void }>({ theme: 'light', change() {} });
export const useAppearance = () => useContext(Appearance);

export function useThemeSetting() {
  const [theme, change] = useState<Mode>(() => {
    try { return localStorage.getItem(key) === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
  });
  useLayoutEffect(() => {
    applyDocumentTheme(document, theme);
    window.electronAPI?.setWindowSymbolColor?.(themeColors[theme].secondary);
    try { localStorage.setItem(key, theme); } catch { /* 本次会话仍然生效 */ }
  }, [theme]);
  return { theme, change };
}

export function ThemeSetting() {
  const { theme, change } = useAppearance();
  return <div className="theme-setting"><strong>外观主题</strong>
    <Segmented value={theme} onChange={change} options={[
      { value: 'light', icon: <SunOutlined />, label: '浅色' },
      { value: 'dark', icon: <MoonOutlined />, label: '深色' },
    ]} />
  </div>;
}
