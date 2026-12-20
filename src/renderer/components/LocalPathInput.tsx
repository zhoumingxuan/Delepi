import { App, Button, Input, Space } from 'antd';
import { FileOutlined, FolderOpenOutlined } from '@ant-design/icons';

type Props = {
  id?: string;
  value: string;
  onChange: (path: string) => void;
  directoryOnly?: boolean;
  disabled?: boolean;
  onSubmit?: () => void;
};

export function LocalPathInput({ id, value, onChange, directoryOnly, disabled, onSubmit }: Props) {
  const { message } = App.useApp();
  const pick = async (directory: boolean) => {
    const api = window.electronAPI as unknown as { dialog: {
      showOpenDialog: (options: unknown) => Promise<{ canceled: boolean; filePaths: string[] }>;
    } };
    try {
      const result = await api.dialog.showOpenDialog({ properties: [directory ? 'openDirectory' : 'openFile'] });
      if (!result.canceled && result.filePaths[0]) onChange(result.filePaths[0]);
    } catch {
      message.error('无法打开选择器，可直接粘贴路径');
    }
  };
  return <Space.Compact block>
    <Input id={id} disabled={disabled} placeholder={directoryOnly ? '粘贴本机文件夹路径' : '文件或文件夹的完整路径'} autoFocus={!directoryOnly}
      value={value} onChange={e => onChange(e.target.value)}
      onPressEnter={e => { if (!e.nativeEvent.isComposing && value.trim()) onSubmit?.(); }} />
    {!directoryOnly && <Button disabled={disabled} title="选择文件" aria-label="选择文件" icon={<FileOutlined />} onClick={() => pick(false)} />}
    <Button disabled={disabled} title="选择文件夹" aria-label="选择文件夹" icon={<FolderOpenOutlined />} onClick={() => pick(true)} />
  </Space.Compact>;
}
