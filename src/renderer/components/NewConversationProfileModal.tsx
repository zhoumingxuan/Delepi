/**
 * NewConversationProfileModal 新建对话方案选择 Modal
 *
 * 触发条件：主进程「最近选择的配置方案 ID」全局变量为空（客户端重启后 / 从未选择过方案）。
 * 行为约束：
 * - 不预选任一方案：初始无选中，未选择时「确定」按钮禁用；
 * - 用户取消：仅关闭弹框，不创建对话、不写入全局变量；
 * - 方案列表为空：展示空态说明，「确定」按钮禁用，仅可取消。
 */

import { useEffect, useState } from 'react';
import { Modal, Select, Typography } from 'antd';
import type { ModelProfile } from '@shared/types/config';

export interface NewConversationProfileModalProps {
  /** 是否显示 Modal */
  open: boolean;
  /** 当前全部模型配置方案（主进程 conv:create-precheck 返回） */
  profiles: ModelProfile[];
  /** 取消：仅关闭弹框，不创建对话、不写入全局变量 */
  onCancel: () => void;
  /** 确认：传入用户选中的方案 ID（必非空） */
  onConfirm: (profileId: string) => void;
}

export function NewConversationProfileModal({
  open,
  profiles,
  onCancel,
  onConfirm,
}: NewConversationProfileModalProps) {
  const [selectedProfileId, setSelectedProfileId] = useState('');

  // 关闭即清空选中：下次打开从「无选中」开始，禁止预选/默认选中任一方案
  useEffect(() => {
    if (!open) {
      setSelectedProfileId('');
    }
  }, [open]);

  return (
    <Modal
      open={open}
      title="选择模型配置方案"
      okText="确定"
      cancelText="取消"
      okButtonProps={{ disabled: selectedProfileId === '' }}
      onOk={() => {
        if (selectedProfileId === '') {
          return;
        }
        onConfirm(selectedProfileId);
      }}
      onCancel={onCancel}
      width={480}
      centered
      destroyOnHidden
    >
      {profiles.length === 0 ? (
        <Typography.Text type="secondary">
          暂无可用方案：请先在「模型配置」中新建方案
        </Typography.Text>
      ) : (
        <Select
          style={{ width: '100%' }}
          placeholder="请选择配置方案"
          value={selectedProfileId === '' ? undefined : selectedProfileId}
          onChange={(value: string) => setSelectedProfileId(value)}
          options={profiles.map((item) => ({ value: item.id, label: item.name }))}
        />
      )}
    </Modal>
  );
}
