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
    text: '#e1e4ea', secondary: '#b6bdc9', muted: '#9ca5b3', placeholder: '#929caa',
    surface: '#1b1d21', layer: '#24272d', elevated: '#26292f', line: '#32353c', border: '#666c76',
    primary: '#689df2', blue: '#9bc1ff', success: '#74ceba', danger: '#ff989c', warning: '#f1bf80',
    focus: '#86b3f5', 'row-hover': '#2c3037', 'row-selected': '#283c57',
    disabled: '#808895', 'disabled-bg': '#2a2d33',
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
