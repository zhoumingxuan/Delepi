import { useState } from 'react';
import { Alert, App, Button, Modal } from 'antd';
import { WarningOutlined } from '@ant-design/icons';
import { diffFileLimit, diffSizeError, exceedsDiffLimit, type ProjectPath } from '@shared/project-files';
import { usePanelDocument } from './PanelWindow';
import { DiffView } from './DiffView';

type Props = {
  action: 'save' | 'rename' | 'delete';
  file: ProjectPath;
  content: () => string;
  copy: () => void;
  reload: () => void;
  replace: (version: string, compared: string) => void;
};

// 只有用户请求比较时才读取另一份文件，确认写入仍以这次比较的版本为准。
export function FileConflict({ action, file, content, copy, reload, replace }: Props) {
  const panel = usePanelDocument();
  const { modal } = App.useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [comparison, setComparison] = useState<{ patch: string; version: string; text: string; readOnly?: string }>();
  async function compare() {
    setBusy(true);
    setError('');
    try {
      const disk = await window.electronAPI.projectFiles.readText(file, 'compare');
      if ('error' in disk) return setError(disk.error);
      if (disk.size > diffFileLimit) return setError(diffSizeError);
      const text = content();
      if (exceedsDiffLimit(text, disk.format)) return setError(diffSizeError);
      const diff = await import('diff');
      const result = diff.structuredPatch('已保存版本', '当前编辑内容', disk.text, text, '', '', {
        context: diffFileLimit, timeout: 500,
      });
      if (!result) return setError('差异过多，建议先复制当前内容。');
      setComparison({ text, patch: result.hunks.length ? diff.formatPatch(result) : '', version: disk.version, readOnly: disk.readOnly });
    } catch { setError('暂时无法比较，请重试。'); }
    finally { setBusy(false); }
  }
  const close = () => setComparison(undefined);
  return <>
    <div className="file-conflict" role="alert">
      <span><WarningOutlined /> {action === 'save' ? '其他窗口已更新此文件。你的修改尚未保存。'
        : action === 'rename' ? '文件或上级目录已改名，请从新位置打开。' : '文件已删除，当前内容仍可复制。'}</span>
      <div>
        {action === 'save' && <Button size="small" type="link" loading={busy} onClick={compare}>比较更改</Button>}
        <Button size="small" type="text" onClick={copy}>复制内容</Button>
        {action === 'save' && <Button size="small" type="text" onClick={reload}>重新载入</Button>}
      </div>
      {error && <span>{error}</span>}
    </div>
    {comparison && <Modal open centered title="比较已保存版本和我的修改" width="max(88vw, min(64rem, 100vw))"
      getContainer={panel.body} onCancel={close} footer={<div className="conflict-actions">
        <Button onClick={close}>继续编辑</Button>
        <Button onClick={() => { close(); reload(); }}>重新载入</Button>
        {comparison.patch && !comparison.readOnly && <Button danger onClick={() => {
          modal.confirm({ title: '要覆盖其他窗口保存的版本吗？', content: '如果文件再次变化，本次保存会停止。',
            getContainer: panel.body, autoFocusButton: 'cancel', okText: '确认覆盖', cancelText: '取消',
            okButtonProps: { danger: true }, onOk: () => { close(); replace(comparison.version, comparison.text); } });
        }}>保存我的版本</Button>}
      </div>}>
      <div className="conflict-diff">{comparison.patch ? <DiffView patch={comparison.patch} full leftLabel="已保存版本" rightLabel="我的修改" />
        : <Alert type="info" title="两个版本内容相同" />}</div>
    </Modal>}
  </>;
}
