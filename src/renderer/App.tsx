/**
 * 根组件
 * 整合 ChatShell + 单主题 ConfigProvider
 *
 *  样式基础：
 * - 单主题 token 体系（沿用 operation_strategy.md 第 4.2/4.3 节）
 * - 删除双主题切换（ 完整执行主题移除，本阶段先做基础清理）
 */

import { ConfigProvider, App as AntApp, theme } from 'antd';
import type { ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { lazy, Suspense } from 'react';
const file = new URLSearchParams(window.location.hash.slice(1)).get('file');
import { FileViewer } from './components/FileViewer';
const ChatShell = lazy(() => import('./components/ChatShell').then(m => ({ default: m.ChatShell })));
const UpdatePrompt = lazy(() => import('./components/UpdatePrompt').then(m => ({ default: m.UpdatePrompt })));
import { ScreenLock } from './components/ScreenLock';

/**
 * 单主题 baseToken（沿用 operation_strategy.md 第 4.3 节）
 * 本项目旧 CSS 变量 → antd v6 token 映射（详见 4.2 节）
 */
const baseToken: ThemeConfig['token'] = {
  colorPrimary: '#166ade',
  colorInfo: '#166ade',
  colorSuccess: '#09836c',
  colorBgLayout: '#f6f8fb',
  colorBgContainer: '#ffffff',
  colorBgElevated: '#ffffff',
  colorText: '#17233c',
  colorTextSecondary: '#6b7280',
  colorBorder: '#e5e7eb',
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
  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: theme.defaultAlgorithm,
        token: baseToken,
        components: {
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
  );
}
