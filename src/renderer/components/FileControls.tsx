import { Button, Pagination, Spin } from 'antd';
import { VerticalLeftOutlined, VerticalRightOutlined } from '@ant-design/icons';
import type { TextDocument } from '@shared/project-files';
import '../styles/file-controls.css';

export function FileLoading({ label = '正在打开文件…', progress }: { label?: string; progress?: number }) {
  return <div role="status" className="file-loading">
    <Spin size="small" /><span>{label}</span>
    {progress !== undefined && <progress aria-label="文件读取进度" value={progress} max={1} />}
  </div>;
}

export function fileSize(bytes: number) {
  const scale = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0;
  return Number((bytes / 1024 ** scale).toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB'][scale];
}

type Pages = {
  page: NonNullable<TextDocument['page']>;
  size: number;
  disabled: boolean;
  onChange: (page: number) => void;
};

export function FilePages({ page: { index, count }, size, disabled, onChange }: Pages) {
  return <div className="file-pages" role="group" aria-label="文件分段">
    <span title="按需读取，行号和查找范围以当前段为准">{fileSize(size)} · 分段只读</span>
    <div>
      <Button type="text" size="small" title="第一段" aria-label="第一段" disabled={disabled || index === 0}
        onClick={() => onChange(0)} icon={<VerticalRightOutlined />} />
      <Pagination size="small" simple showSizeChanger={false} pageSize={1} current={index + 1} total={count}
        disabled={disabled} onChange={next => onChange(next - 1)} />
      <Button type="text" size="small" title="最后一段" aria-label="最后一段" disabled={disabled || index === count - 1}
        onClick={() => onChange(count - 1)} icon={<VerticalLeftOutlined />} />
    </div>
  </div>;
}