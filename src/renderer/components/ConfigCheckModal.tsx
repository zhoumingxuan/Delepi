/**
 * ConfigCheckModal 配置检查 Modal 组件
 *
 * 功能：
 * - 消息发送前检测配置完整性，缺失时弹窗阻断
 * - 缺失项逐条以顶部 message 错误提示展示（llm_config / python_config 均为 error 级）
 * - 底部 [我知道了] + [前往配置 →] 按钮
 * - 前往配置：关闭 Modal → 打开 ConfigDrawer 并切换到对应 Tab
 */

import { useCallback, useEffect, useRef } from 'react';
import { Modal, App as AntApp, Button, Space } from 'antd';
import { WarningOutlined } from '@ant-design/icons';
import type { ConfigMissingItem } from '../../shared/types/config';

// ---------------------------------------------------------------------------
// Props 接口（导出供 ChatShell 使用）
// ---------------------------------------------------------------------------

export interface ConfigCheckModalProps {
  /** 是否显示 Modal */
  open: boolean;
  /** 缺失的配置项列表 */
  missingItems: ConfigMissingItem[];
  /** 关闭 Modal 回调 */
  onClose: () => void;
  /** 前往配置回调，传入目标 Tab */
  onGoToConfig: (tab: 'model' | 'python') => void;
}

// ---------------------------------------------------------------------------
// ConfigCheckModal 组件
// ---------------------------------------------------------------------------

export function ConfigCheckModal({
  open,
  missingItems,
  onClose,
  onGoToConfig,
}: ConfigCheckModalProps) {
  const { message: messageApi } = AntApp.useApp();
  /** 已提示过的缺失项指纹：Modal 重复渲染不重复弹出同一批提示 */
  const notifiedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      notifiedKeyRef.current = null;
      return;
    }
    if (missingItems.length === 0) {
      return;
    }
    const key = missingItems
      .map((item) => `${item.type}|${item.label}|${item.detail.join('|')}`)
      .join('\n');
    if (notifiedKeyRef.current === key) {
      return;
    }
    notifiedKeyRef.current = key;
    missingItems.forEach((item) => {
      const detail = item.detail.length > 0 ? `：${item.detail.join('；')}` : '';
      messageApi.error(`${item.label}${detail}`);
    });
  }, [missingItems, messageApi, open]);

  /**
   * 前往配置：关闭 Modal → 下一帧打开 ConfigDrawer 并切换 Tab
   * 取第一个缺失项的 targetTab 作为跳转目标
   */
  const handleGoToConfig = useCallback(() => {
    const targetTab = missingItems[0]?.targetTab ?? 'model';
    onClose();
    requestAnimationFrame(() => {
      onGoToConfig(targetTab);
    });
  }, [missingItems, onClose, onGoToConfig]);

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={480}
      centered
      closable
      title={
        <Space>
          <WarningOutlined style={{ color: '#faad14', fontSize: 16 }} />
          <span>配置未完成</span>
        </Space>
      }
      footer={
        <Space>
          <Button onClick={onClose}>我知道了</Button>
          <Button type="primary" onClick={handleGoToConfig}>
            前往配置 →
          </Button>
        </Space>
      }
    >
      {null}
    </Modal>
  );
}
