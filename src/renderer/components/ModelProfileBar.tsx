import { Button, Dropdown, Segmented, Select } from 'antd';
import { DeleteOutlined, DownloadOutlined, MoreOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import type { ModelProfile } from '@shared/types/config';

export type ModelSection = 'main' | 'executor' | 'vision';
interface Props {
  profiles: ModelProfile[];
  selected: ModelProfile | null;
  bound: boolean;
  busy: boolean;
  saving: boolean;
  failed: boolean;
  section: ModelSection;
  onSection: (section: ModelSection) => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onImport: () => void;
  onExport: () => void;
  onDelete: (id: string) => void;
  onRetry: () => void;
}

export function ModelProfileBar(props: Props) {
  const { profiles, selected, bound, busy, saving, failed } = props;
  const scope = bound ? '当前对话方案' : '全局默认方案';
  const sections = [
    { value: 'main', label: '主智能体' },
    { value: 'executor', label: '执行智能体' },
    { value: 'vision', label: '视觉识别' },
  ];
  return <div className="profile-bar">
    <div className="profile-line">
      <strong>{scope}</strong>
      <Select showSearch={{ optionFilterProp: 'label' }} aria-label={scope}
        value={selected?.id} placeholder={profiles.length ? '选择方案' : '暂无方案'}
        onChange={props.onSelect} loading={busy} disabled={busy || !profiles.length || failed}
        options={profiles.map(p => ({ label: p.name, value: p.id }))} />
      <Button type={selected ? 'default' : 'primary'} disabled={busy || failed} icon={<PlusOutlined />} onClick={props.onCreate}>新建方案</Button>
      <Dropdown trigger={['click']} disabled={busy || failed} menu={{
        items: [
          { key: 'import', label: '导入方案', icon: <UploadOutlined /> },
          { key: 'export', label: '导出当前方案', disabled: !selected, icon: <DownloadOutlined /> },
          { type: 'divider' },
          { key: 'delete', label: '删除当前方案', disabled: !selected, danger: true, icon: <DeleteOutlined /> },
        ],
        onClick: ({ key }) => {
          if (key === 'import') props.onImport();
          if (key === 'export') props.onExport();
          if (key === 'delete' && selected) props.onDelete(selected.id);
        },
      }}><Button aria-label="管理方案" title="导入、导出或删除" icon={<MoreOutlined />} /></Dropdown>
    </div>
    <div className="profile-note" role="status">
      {failed ? <>方案加载失败<Button type="link" size="small" onClick={props.onRetry}>重试</Button></>
        : saving ? '正在保存…' : busy ? '正在加载…'
        : !selected ? profiles.length ? '选择方案后即可编辑' : '新建或从更多菜单导入方案'
        : bound ? '切换仅影响当前对话。编辑自动保存，所有使用该方案的对话共享修改。'
        : '编辑自动保存，所有使用该方案的对话共享修改。'}
    </div>
    {selected && <Segmented block options={sections} value={props.section}
      onChange={value => props.onSection(value as ModelSection)} />}
  </div>;
}
