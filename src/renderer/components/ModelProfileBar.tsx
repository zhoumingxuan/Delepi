import { Button, Dropdown, Flex, Radio, Segmented, Select, Typography } from 'antd';
import { DeleteOutlined, DownloadOutlined, MoreOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import type { ModelProfile } from '@shared/types/config';
import { connectionDifferences, modelFields, type ModelSection } from '@shared/model-mode';

const sections: { value: ModelSection; label: string }[] = [
  { value: 'main', label: '主智能体' },
  { value: 'executor', label: '执行智能体' },
  { value: 'vision', label: '视觉识别' },
];

interface Props {
  profiles: ModelProfile[];
  selected: ModelProfile | null;
  bound: boolean;
  busy: boolean;
  saving: boolean;
  failed: boolean;
  section: ModelSection;
  unified: boolean;
  visionEnabled: boolean;
  onMode: (unified: boolean) => void;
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
  const { unified } = props;
  return <div className="profile-bar">
    <div className="profile-line">
      <strong>{scope}</strong>
      <Select showSearch={{ optionFilterProp: 'label' }} aria-label={scope}
        value={selected?.id} placeholder={profiles.length ? '选择方案' : '暂无方案'}
        onSelect={props.onSelect} loading={busy} disabled={busy || !profiles.length || failed}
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
        : !selected ? profiles.length ? '选择方案后即可编辑' : '新建方案后即可填写，也可从更多菜单导入已有方案。'
        : bound ? '切换仅影响当前对话。编辑自动保存，所有使用该方案的对话共享修改。'
        : '编辑自动保存，所有使用该方案的对话共享修改。'}
    </div>
    {(selected || !profiles.length) && !failed && <Flex align="center" gap={16} wrap style={{ minHeight: 36 }}>
      <Radio.Group aria-label="模型配置方式" disabled={busy || !selected} value={unified}
        onChange={e => props.onMode(e.target.value)}>
        <Radio value={true}>统一配置</Radio>
        <Radio value={false}>分别配置</Radio>
      </Radio.Group>
      {unified
        ? <Typography.Text type="secondary">{props.visionEnabled ? '对话、任务执行和视觉识别使用同一模型' : '对话和任务执行使用同一模型'}</Typography.Text>
        : <Segmented block style={{ flex: 1 }} options={sections} value={props.section} disabled={busy}
            onChange={value => props.onSection(value as ModelSection)} />}
    </Flex>}
  </div>;
}

export function modelSources(profile: ModelProfile, visionEnabled: boolean) {
  if (!connectionDifferences(profile, visionEnabled).length) return sections.slice(0, 2);
  const available = visionEnabled ? sections : sections.slice(0, 2);
  const configured = available.filter(({ value }) => modelFields[value].some(key => profile[key]));
  return configured.length ? configured : sections.filter(({ value }) => value !== 'vision');
}

export function ModelSourceChoice({ profile, busy, source, onChange, visionEnabled }: {
  profile: ModelProfile;
  visionEnabled: boolean;
  busy: boolean;
  source: ModelSection;
  onChange: (source: ModelSection) => void;
}) {
  const differences = connectionDifferences(profile, visionEnabled);
  if (!differences.length) {
    return <Flex vertical gap={14} className="model-source">
      <Typography.Text strong>选择统一后的思考程度</Typography.Text>
      <Radio.Group value={source} disabled={busy} onChange={e => onChange(e.target.value)}>
        <Flex vertical gap={12}>
          <Radio value="main">主智能体 · {profile.mainThinkingLevel || '默认'}</Radio>
          <Radio value="executor">执行智能体 · {profile.executorThinkingLevel || '默认'}</Radio>
        </Flex>
      </Radio.Group>
      <Typography.Text type="secondary">仅更新两个智能体的思考程度，其他设置保持不变。</Typography.Text>
    </Flex>;
  }
  const fields = differences.map(i => ['接口地址', 'API 密钥', '模型名称'][i]).join('、');
  const agent = source === 'executor' ? 'executor' : 'main';
  const protocol = profile[`${agent}ModelProtocol`] === 'responses' ? 'Response API' : 'Chat Completion';
  const effort = profile[`${agent}ThinkingLevel`] || '默认';
  return <Flex vertical gap={14} className="model-source">
    <Typography.Text strong>选择要保留的模型配置</Typography.Text>
    <Radio.Group value={source} disabled={busy} onChange={e => onChange(e.target.value)}>
      <Flex vertical gap={10}>
        {modelSources(profile, visionEnabled).map(({ value, label }) => {
          const [url, , model] = modelFields[value];
          return <Radio key={value} value={value}>
            <span className="model-origin">
              <span>{label}</span>
              <Typography.Text ellipsis={{ tooltip: profile[model] }}>{profile[model] || '未填写模型名称'}</Typography.Text>
              <Typography.Text ellipsis={{ tooltip: profile[url] }} type="secondary">{profile[url] || '未填写地址'}</Typography.Text>
            </span>
          </Radio>;
        })}
      </Flex>
    </Radio.Group>
    <Typography.Text type="secondary">
      确认后将覆盖{visionEnabled ? '另外两组' : '另一个智能体'}的{fields}。<br />
      {source === 'vision' ? '沿用主智能体设置' : '两个智能体共用'} · {protocol} · 思考程度 {effort}
    </Typography.Text>
  </Flex>;
}
