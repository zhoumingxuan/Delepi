import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, Dropdown, Flex, Input, Modal, Select, Spin, Tabs, Typography } from 'antd';
import { MoreOutlined, PlusOutlined, ToolOutlined } from '@ant-design/icons';
import { missingFile, readTools, type RoleAction, type RoleView, type ToolFiles } from '@shared/role-tools';
import { ToolPackageEditor } from './ToolPackageEditor';
import { RolePromptEditor, type PromptDraft } from './RolePromptEditor';
import '../styles/role-tools.css';

function reason(error: unknown) {
  return String(error).replace(/^(?:Error: )?Error invoking remote method '[^']*': /, '').replace(/^Error: /, '');
}

type EditingTool = { original?: string; files: ToolFiles };

function RoleTools({ role, tools, busy, edit, confirmDelete }: {
  role: string;
  tools: ToolFiles[];
  busy: boolean;
  edit: (value: EditingTool) => void;
  confirmDelete: (name: string, count: number) => void;
}) {
  const packages = useMemo(() => tools.map(files => ({ files, tools: readTools(files) })), [tools]);
  const add = <Button type="primary" icon={<PlusOutlined />} disabled={busy}
    onClick={() => edit({ files: { yaml: '', json: '', scripts: {} } })}>添加工具</Button>;
  return packages.length ? <>
    <Flex align="center" justify="space-between" className="role-section">
      <strong>MCP 工具</strong>{add}
    </Flex>
    {packages.map(({ files, tools }) => {
      const { name } = tools[0];
      return <div className="role-tool-row" key={name}>
        <div>
          {tools.map(tool => <section key={tool.name}>
            <strong>{tool.name}</strong>
            {missingFile(tool) && <span className="role-draft">草稿 · {missingFile(tool)}</span>}
            <p>{tool.conditions}</p>
          </section>)}
        </div>
        <Button size="small" type="link" onClick={() => edit({ original: name, files })}>
          {tools.some(missingFile) ? '补齐' : '编辑'}
        </Button>
        <Dropdown trigger={['click']} menu={{
          items: [{ key: 'remove', label: tools.length > 1 ? '移除工具包' : '移除工具', danger: true }],
          onClick: () => confirmDelete(name, tools.length),
        }}><Button size="small" type="text" aria-label={name + '的操作'} icon={<MoreOutlined />} /></Dropdown>
      </div>;
    })}
  </> : <div className="role-empty">
    <ToolOutlined />
    <strong>为「{role}」添加 MCP 工具</strong>
    <p>同一角色的成员共享工具。可导入已有文件，或从示例开始。</p>
    {add}
  </div>;
}

export function RoleManagementTab({ active }: { active: boolean }) {
  const { message, modal } = App.useApp();
  const [view, setView] = useState<RoleView>({ roles: [], tools: [] });
  const [busy, setBusy] = useState(false);
  const [editing, edit] = useState<EditingTool>();
  const [naming, setNaming] = useState<{ id?: number; name: string }>();
  const [drafts, setDrafts] = useState<Record<number, PromptDraft>>({});
  const current = useRef<number>(1);
  const role = view.roles.find(item => item.id === view.selected);

  function setDraft(id: number, draft?: PromptDraft) {
    setDrafts(previous => {
      const next = { ...previous };
      if (draft) next[id] = draft;
      else delete next[id];
      return next;
    });
  }

  async function update(request: RoleAction) {
    setBusy(true);
    try {
      const result = await window.electronAPI.roles(request);
      setView(result);
      if (request.action === 'savePrompt' || request.action === 'deleteRole') setDraft(request.id);
      current.current = result.selected ?? 1;
      return true;
    } catch (error) {
      message.error(reason(error));
      return false;
    } finally { setBusy(false); }
  }

  useEffect(() => {
    if (active) void update({ action: 'tools', id: current.current });
  }, [active]);

  function confirmDelete(name?: string, count = 1) {
    if (!role) return;
    modal.confirm({
      title: count > 1 ? '移除「' + name + '」等 ' + count + ' 个接口？' :
        name ? '移除工具「' + name + '」？' : '删除角色「' + role.name + '」？',
      content: name ? '该角色的成员将在下次任务中失去此工具。' : '该角色的提示词、工具与草稿也会删除。',
      okText: name ? '移除' : '删除', cancelText: '取消', okButtonProps: { danger: true },
      onOk: () => update(name ? { action: 'deleteTool', id: role.id, name } : { action: 'deleteRole', id: role.id }),
    });
  }

  return <Spin spinning={busy} delay={200} classNames={{ root: 'role-management', container: 'role-tools' }}>
    <Flex gap={8} align="center" wrap>
      <Select aria-label="选择角色" value={role?.id} disabled={busy} placeholder="选择角色" showSearch
        optionFilterProp="label" style={{ flex: '1 1 150px', minWidth: 0 }}
        options={view.roles.map(item => ({
          value: item.id,
          label: drafts[item.id] && item.id !== role?.id ? item.name + ' · 未保存' : item.name,
        }))}
        onChange={id => void update({ action: 'tools', id })} />
      <Button disabled={busy} onClick={() => setNaming({ name: '' })} icon={<PlusOutlined />}>新增角色</Button>
      {role && !role.builtin && <Dropdown trigger={['click']} menu={{
        items: [
          { key: 'rename', label: '重命名' },
          { key: 'delete', danger: true, disabled: !!role.members.length, label: role.members.length ? '请先移出成员再删除' : '删除角色' },
        ],
        onClick: ({ key }) => key === 'rename' ? setNaming({ id: role.id, name: role.name }) : confirmDelete(),
      }}><Button aria-label="角色操作" icon={<MoreOutlined />} /></Dropdown>}
    </Flex>
    {role && <>
      <Typography.Text className="role-users" ellipsis={{ tooltip: true }}>
        {role.members.length ? '使用此角色的成员　' + role.members.join('、') :
          '暂无成员。可在「人员与技能」中为成员选择此角色。'}
      </Typography.Text>
      <Tabs className="role-tabs" items={[{
        key: 'prompt',
        label: '系统提示词',
        children: view.configuration && view.deliveries && <RolePromptEditor
          role={role.name} configuration={view.configuration} deliveries={view.deliveries} busy={busy}
          draft={drafts[role.id]} onChange={draft => setDraft(role.id, draft)} onSave={async draft => {
            if (await update({ action: 'savePrompt', id: role.id, ...draft })) message.success('已保存，下次委派生效');
          }} />,
      }, {
        key: 'tools',
        label: '角色工具',
        children: <RoleTools role={role.name} tools={view.tools} busy={busy} edit={edit} confirmDelete={confirmDelete} />,
      }]} />
    </>}
    {naming && <Modal open centered width={400} title={naming.id ? '重命名角色' : '新增角色'}
      okText="保存" cancelText="取消" confirmLoading={busy} okButtonProps={{ disabled: !naming.name.trim() }}
      onCancel={() => !busy && setNaming(undefined)} onOk={async () => {
        if (await update({ action: 'saveRole', ...naming })) setNaming(undefined);
      }}>
      <Input autoFocus aria-label="角色名称" placeholder="角色名称，例如财务分析师" maxLength={32} value={naming.name}
        onChange={e => setNaming({ ...naming, name: e.target.value })} />
    </Modal>}
    {role && editing && <ToolPackageEditor role={role.name} initial={editing.files} busy={busy}
      onClose={() => edit(undefined)} onSave={async files => {
        if (await update({ action: 'saveTool', id: role.id, original: editing.original, files })) {
          edit(undefined);
          message.success(readTools(files).every(missingFile) ? '已保存草稿' : '已保存，下次委派生效');
        }
      }} />}
  </Spin>;
}
