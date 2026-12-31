import { Appearance, useThemeSetting } from './components/Appearance';
import { ConfigProvider, App as AntApp, theme } from 'antd';
import type { ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { lazy, Suspense } from 'react';
const file = new URLSearchParams(window.location.hash.slice(1)).get('file');
import { FileViewer } from './components/FileViewer';
const ChatShell = lazy(() => import('./components/ChatShell').then(m => ({ default: m.ChatShell })));
const UpdatePrompt = lazy(() => import('./components/UpdatePrompt').then(m => ({ default: m.UpdatePrompt })));
import { ScreenLock } from './components/ScreenLock';

const baseToken: ThemeConfig['token'] = {
  colorPrimary: '#166ade',
  colorInfo: '#166ade',
  colorSuccess: '#09836c',
  colorBgLayout: '#f6f8fb',
  colorBgContainer: '#ffffff',
  colorBgElevated: '#ffffff',
  colorText: '#17233c',
  colorTextSecondary: '#6b7280',
  colorTextPlaceholder: '#677589',
  colorBorder: '#c3cddd',
  colorBorderSecondary: '#e5e7eb',
  borderRadius: 8,
  borderRadiusLG: 12,
  borderRadiusSM: 4,
  boxShadow: 'none',
  boxShadowSecondary: '0 8px 32px #1e32511a, 0 0 0 1px #162d530b',
  boxShadowTertiary: 'none',
  controlHeight: 36,
  controlHeightLG: 44,
  fontSize: 14,
  fontSizeLG: 16,
  lineWidth: 1,
  fontFamily: "'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', 'WenQuanYi Micro Hei', sans-serif",
};

export default function App() {
  const appearance = useThemeSetting();
  const dark = appearance.theme === 'dark';
  const selected = dark ? '#23466d' : '#dcecff';
  const hover = dark ? '#29374b' : '#eef4fb';
  const accent = dark ? '#9bc5ff' : '#155bb8';
  return (
    <Appearance.Provider value={appearance}>
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: dark ? {
          ...baseToken, colorPrimary: '#629cff', colorInfo: '#629cff', colorSuccess: '#45c9a6',
          colorBgLayout: '#111720', colorBgContainer: '#19212e', colorBgElevated: '#202b3b',
          colorText: '#e1e8f3', colorTextSecondary: '#a4b2c7', colorBorder: '#536681',
          colorTextPlaceholder: '#9caec6', colorTextTertiary: '#a2b3ca', colorTextDisabled: '#8292aa',
          controlItemBgHover: hover, controlItemBgActive: selected, controlItemBgActiveHover: '#2b517d',
          colorPrimaryText: accent, colorLink: accent, colorLinkHover: '#c3ddff',
          colorBorderSecondary: '#303d50', boxShadowSecondary: '0 12px 36px #0006',
        } : baseToken,
        components: {
          Checkbox: { colorBorder: dark ? '#788da9' : '#8191a9' },
          Radio: { colorBorder: dark ? '#788da9' : '#8191a9' },
          Input: { activeBorderColor: accent, hoverBorderColor: dark ? '#7091b9' : '#6596d5' },
          Tabs: { itemActiveColor: accent, itemSelectedColor: accent, inkBarColor: accent },
          Segmented: { itemSelectedBg: selected, itemSelectedColor: accent, itemHoverBg: hover },
          Select: { optionActiveBg: hover, optionSelectedBg: selected, optionSelectedColor: accent },
          Table: { rowHoverBg: hover, rowSelectedBg: selected, rowSelectedHoverBg: dark ? '#2b517d' : '#d2e5ff' },
          Dropdown: { controlItemBgHover: hover, controlItemBgActive: selected },
          Button: {
            contentFontSize: 14,
            primaryShadow: 'none',
          },
        },
      }}
    >
      <AntApp>
        <ScreenLock>
          <FileViewer initialPath={file}>
            <Suspense fallback={null}><ChatShell /><UpdatePrompt /></Suspense>
          </FileViewer>
        </ScreenLock>
      </AntApp>
    </ConfigProvider>
    </Appearance.Provider>
  );
}
