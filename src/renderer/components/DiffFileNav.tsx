import { useMemo, type ReactNode } from 'react';
import { Button, Select } from 'antd';
import { FileOutlined, LeftOutlined, RightOutlined } from '@ant-design/icons';

function fileLabel(path: string) {
  const slash = path.lastIndexOf('/');
  return <span className="diff-path" title={path}>
    <span>{path.slice(slash + 1)}</span>
    {slash > 0 && <small>{path.slice(0, slash)}</small>}
  </span>;
}

export function DiffFileNav({ paths, index, select, children }: {
  paths: string[]; index: number; select: (index: number) => void; children?: ReactNode;
}) {
  const options = useMemo(() => paths.map((label, value) => ({ label, value })), [paths]);
  const multiple = paths.length > 1;
  return <nav className="diff-file-nav" aria-label="差异文件">
    <FileOutlined />
    {multiple ? <Select aria-label="切换文件" size="small" variant="filled"
      showSearch={{ optionFilterProp: 'label' }} options={options} value={index} onChange={select}
      labelRender={() => fileLabel(paths[index])} optionRender={item => fileLabel(item.data.label)}
      notFoundContent="未找到文件" /> : fileLabel(paths[index])}
    {children}
    {multiple && <div className="diff-file-step">
      <Button size="small" type="text" title="上一个文件" aria-label="上一个文件" icon={<LeftOutlined />}
        disabled={index === 0} onClick={() => select(index - 1)} />
      <span aria-live="polite" aria-label={'第 ' + (index + 1) + ' 个文件，共 ' + paths.length + ' 个文件'}>{index + 1} / {paths.length}</span>
      <Button size="small" type="text" title="下一个文件" aria-label="下一个文件" icon={<RightOutlined />}
        disabled={index + 1 === paths.length} onClick={() => select(index + 1)} />
    </div>}
  </nav>;
}
