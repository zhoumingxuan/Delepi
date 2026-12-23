import { useState } from 'react';
import { Button, Flex, Input, Modal, Popconfirm, Radio, Segmented } from 'antd';
import { EyeOutlined, UndoOutlined } from '@ant-design/icons';
import { roleSections, roleSectionText, type DeliveryType, type RoleConfiguration, type RolePrompt } from '@shared/role-tools';

type Section = keyof RolePrompt;
const sections = Object.keys(roleSections) as Section[];
export type PromptDraft = Pick<RoleConfiguration, 'deliveryTypeId' | 'custom'>;

function previewPrompt(prompt: RolePrompt, delivery: DeliveryType) {
  return [
    ...sections.map(key => roleSectionText(prompt, key)).filter(Boolean),
    `# 最终输出\n${delivery.prompt}`,
  ].join('\n\n');
}

export function RolePromptEditor({ role, configuration, deliveries, busy, draft, onChange, onSave }: {
  role: string;
  configuration: RoleConfiguration;
  deliveries: DeliveryType[];
  busy: boolean;
  draft?: PromptDraft;
  onChange: (draft?: PromptDraft) => void;
  onSave: (draft: PromptDraft) => void;
}) {
  const [section, setSection] = useState<Section>('identity');
  const [preview, setPreview] = useState(false);
  const { deliveryTypeId, custom } = draft ?? configuration;
  const delivery = deliveries.find(item => item.id === deliveryTypeId);
  const prompt = { ...configuration.defaults, ...custom };

  function change(next: PromptDraft) {
    const changed = next.deliveryTypeId !== configuration.deliveryTypeId ||
      sections.some(key => next.custom[key] !== configuration.custom[key]);
    onChange(changed ? next : undefined);
  }

  function edit(text?: string) {
    const next = { ...custom };
    // 省略键表示使用默认内容，空字符串表示不使用该章节。
    if (text === undefined || (text === configuration.defaults[section] && configuration.custom[section] === undefined)) {
      delete next[section];
    } else next[section] = text;
    change({ deliveryTypeId, custom: next });
  }

  return <div className="role-prompt">
    <Flex className="role-delivery" align="center" wrap gap="small">
      <strong>交付类型</strong>
      <Radio.Group aria-label="交付类型" value={deliveryTypeId} disabled={busy}
        options={deliveries.map(item => ({ label: item.name, value: item.id }))}
        onChange={e => change({ deliveryTypeId: e.target.value, custom })} />
      <span>{delivery?.description}</span>
    </Flex>
    <Segmented<Section> block aria-label="提示词章节" value={section} onChange={setSection}
      options={sections.map(key => ({
        value: key,
        label: <span className={custom[key] !== configuration.custom[key] ? 'role-changed' : undefined}>
          {roleSections[key]}
        </span>,
      }))} />
    <Input.TextArea key={`${role}:${section}`} aria-label={roleSections[section]} className="role-prompt-source"
      readOnly={busy} value={prompt[section]} spellCheck={false} onChange={e => edit(e.target.value)}
      placeholder="留空后，提示词将省略本节。" />
    <Flex align="center" gap="small" wrap className="role-prompt-actions">
      <span>{custom[section] === undefined ? '默认' : prompt[section].trim() ? '自定义' : '已留空'}</span>
      <Popconfirm title={`恢复「${roleSections[section]}」的默认内容？`} okText="恢复" cancelText="取消"
        disabled={busy || custom[section] === undefined} onConfirm={() => edit()}>
        <Button type="link" size="small" icon={<UndoOutlined />}
          disabled={busy || custom[section] === undefined}>恢复本节默认</Button>
      </Popconfirm>
      <Flex align="center" gap="small">
        {draft && <span role="status">未保存</span>}
        <Button icon={<EyeOutlined />} onClick={() => setPreview(true)} disabled={!delivery}>预览</Button>
        <Button type="primary" disabled={busy || !draft || !delivery} onClick={() => draft && onSave(draft)}>保存</Button>
      </Flex>
    </Flex>
    {preview && delivery && <Modal open centered title={`提示词预览 · ${role}`} width="min(92vw, 58rem)"
      footer={null} onCancel={() => setPreview(false)}>
      <div className="role-preview-scope">可编辑章节与交付要求 · {delivery.name}</div>
      <pre tabIndex={0} className="role-preview">{previewPrompt(prompt, delivery)}</pre>
    </Modal>}
  </div>;
}
