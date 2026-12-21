import { useRef, useState } from 'react';
import { Alert, App, Button, Modal, Upload } from 'antd';
import { DiffOutlined } from '@ant-design/icons';
import { diffFileLimit, diffSizeError, exceedsDiffLimit, type TextFormat } from '@shared/project-files';
import { FileLoading } from './FileControls';
import { DiffView } from './DiffView';
import { usePanelDocument } from './PanelWindow';

function localText(bytes: ArrayBuffer) {
  const marker = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  const encoding = marker[0] === 255 && marker[1] === 254 ? 'utf-16le'
    : marker[0] === 254 && marker[1] === 255 ? 'utf-16be' : 'utf-8';
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
  if (text.includes('\0')) throw Error();
  return text.replace(/\r\n?/g, '\n');
}

type Props = { name: string; size: number; modified?: boolean; format?: TextFormat; source: () => string; compact?: boolean; disabled?: boolean };

export function CompareFile({ name, size, modified, format, source, compact, disabled }: Props) {
  const doc = usePanelDocument();
  const { message } = App.useApp();
  const [dialog, show] = useState<{ file: string; patch?: string; error?: string }>();
  const sequence = useRef(0);
  async function compare(input: File) {
    const file = input.name;
    const id = ++sequence.current;
    if (size > diffFileLimit || input.size > diffFileLimit) return show({ file, error: diffSizeError });
    show({ file });
    try {
      const [bytes, diff] = await Promise.all([input.arrayBuffer(), import('diff')]);
      if (sequence.current !== id) return;
      const before = source();
      if (modified && exceedsDiffLimit(before, format)) return show({ file, error: diffSizeError });
      const after = localText(bytes);
      if (before === after) return show({ file, patch: '' });
      const result = diff.structuredPatch(name, file, before, after, '', '', { context: diffFileLimit, timeout: 500 });
      show(result ? { file, patch: diff.formatPatch(result) } : { file, error: '改动过多，无法完成逐行对比' });
    } catch {
      if (sequence.current === id) show({ file, error: '无法读取所选文件，请选择文本文件' });
    }
  }
  const action = '与本机文件对比';
  if (size > diffFileLimit) return <Button type={compact ? 'text' : 'default'} size="small"
    title={diffSizeError} aria-label={action} icon={<DiffOutlined />} disabled={disabled}
    onClick={() => void message.info(diffSizeError)}>{compact ? null : action}</Button>;
  return <>
    <Upload disabled={disabled} beforeUpload={input => { void compare(input); return Upload.LIST_IGNORE; }} showUploadList={false}>
      <Button type={compact ? 'text' : 'default'} size="small" title={action} aria-label={action}
        disabled={disabled} icon={<DiffOutlined />}>{compact ? null : action}</Button>
    </Upload>
    {dialog && <Modal open centered className="comparing-files" getContainer={doc.body}
      width="min(94vw, 95rem)" title="文件对比" footer={null} onCancel={() => { ++sequence.current; show(undefined); }}>
      {dialog.error ? <Alert type="warning" title={dialog.error} /> :
        dialog.patch === undefined ? <FileLoading label="正在对比文件…" /> :
        dialog.patch === '' ? <div role="status" className="comparison-notice">两份文件内容一致</div> :
        <DiffView patch={dialog.patch} full leftLabel={'当前 · ' + name} rightLabel={'本机 · ' + dialog.file} />}
    </Modal>}
  </>;
}
