import { createContext, useContext, useLayoutEffect, useState } from 'react';
import { Segmented } from 'antd';
import { MoonOutlined, SunOutlined } from '@ant-design/icons';
import '../styles/appearance.css';

type Mode = 'light' | 'dark';
const key = 'delepi.appearance.theme';
export const Appearance = createContext<{ theme: Mode; change: (value: Mode) => void }>({ theme: 'light', change() {} });
export const useAppearance = () => useContext(Appearance);

export function useThemeSetting() {
  const [theme, change] = useState<Mode>(() => {
    try { return localStorage.getItem(key) === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
  });
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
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
