import { Appearance, themeColors, useThemeSetting } from './components/Appearance';
import { ConfigProvider, App as AntApp, theme } from 'antd';
import type { ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { lazy, Suspense } from 'react';
const file = new URLSearchParams(window.location.hash.slice(1)).get('file');
import { FileViewer } from './components/FileViewer';
const ChatShell = lazy(() => import('./components/ChatShell').then(m => ({ default: m.ChatShell })));
const UpdatePrompt = lazy(() => import('./components/UpdatePrompt').then(m => ({ default: m.UpdatePrompt })));
import { ScreenLock } from './components/ScreenLock';

const baseToken: NonNullable<ThemeConfig['token']> = {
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
  const colors = themeColors[appearance.theme];
  const { 'row-selected': selected, 'row-hover': hover, blue: accent } = colors;
  const selectedHover = dark ? '#324966' : '#d2e5ff';
  const fieldBorder = { activeBorderColor: colors.focus, hoverBorderColor: dark ? '#8396b2' : '#6596d5' };
  const inputStyle = { ...fieldBorder, activeShadow: 'none', errorActiveShadow: 'none', warningActiveShadow: 'none' };
  return (
    <Appearance.Provider value={appearance}>
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          ...baseToken, colorPrimary: colors.primary, colorInfo: colors.primary, colorSuccess: dark ? '#45c9a6' : '#09836c',
          colorBgLayout: colors.layer, colorBgContainer: colors.surface,
          colorBgElevated: colors.elevated, colorBorder: colors.border, colorBorderSecondary: colors.line,
          colorText: colors.text, colorTextSecondary: colors.secondary, colorTextTertiary: colors.muted,
          colorTextDescription: colors.secondary, colorTextPlaceholder: colors.placeholder,
          colorTextDisabled: colors.disabled, colorBgContainerDisabled: colors['disabled-bg'],
          colorPrimaryText: accent, colorInfoText: accent, colorSuccessText: colors.success,
          colorErrorText: colors.danger, colorWarningText: colors.warning,
          colorLink: accent, colorLinkHover: dark ? '#c3ddff' : colors.primary,
          colorPrimaryBorder: colors.focus, controlItemBgHover: hover, controlItemBgActive: selected,
          controlItemBgActiveHover: selectedHover,
          ...(dark && {
            colorSplit: colors.line, colorPrimaryBg: selected, colorPrimaryBgHover: selectedHover,
            colorIcon: colors.muted, colorIconHover: colors.text,
            controlOutline: 'transparent', colorErrorOutline: 'transparent', colorWarningOutline: 'transparent',
          }),
          boxShadowSecondary: dark ? '0 12px 36px #0006' : baseToken.boxShadowSecondary,
        },
        components: {
          Drawer: { colorBgElevated: colors.surface },
          Checkbox: { colorBorder: dark ? '#858e9c' : '#8191a9' },
          Radio: { colorBorder: dark ? '#858e9c' : '#8191a9' },
          Input: inputStyle,
          InputNumber: inputStyle,
          Tabs: { itemActiveColor: accent, itemSelectedColor: accent, inkBarColor: accent },
          Segmented: { itemSelectedBg: selected, itemSelectedColor: accent, itemHoverBg: hover },
          Select: { optionActiveBg: hover, optionSelectedBg: selected, optionSelectedColor: accent, ...fieldBorder, activeOutlineColor: 'transparent' },
          Table: { rowHoverBg: hover, rowSelectedBg: selected, rowSelectedHoverBg: selectedHover },
          Dropdown: { colorPrimary: accent },
          Button: {
            contentFontSize: 14,
            primaryShadow: 'none',
            ...(dark && {
              defaultShadow: 'none', defaultBorderColor: '#4b505a',
              colorPrimary: '#3167b8', colorPrimaryHover: '#2b6cca', colorPrimaryActive: '#24559b',
            }),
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
