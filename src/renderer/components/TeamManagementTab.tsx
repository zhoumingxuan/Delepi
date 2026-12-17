/**
 * TeamManagementTab — 人员管理 Tab 组件（成员增删改查 + 基础技能标签绑定）
 *
 * 功能：
 * - 成员表格：人员昵称 / 角色类型 / 职业 / 职责 / 多任务并行 / 启用状态 / 基础技能标签 / 沉淀技能 / 操作
 * - 关键字过滤：在已加载的昵称、角色、职业、职责和技能标签中检索
 * - 新增/编辑弹框：antd Modal 承载表单，昵称、角色类型（中文单选）、职业、职责、
 *   多任务并行开关、启用状态开关、基础技能标签多选（选项=主进程固定返回的内置基础技能集合）
 * - 删除：Modal 二次确认，主进程在事务内同时清理 team_members 与 team_member_skills
 * - 昵称唯一：前端做「已存在」提示，最终由主进程事务内 SELECT 查重兜底（表无 UNIQUE 约束）
 *
 * 类型说明：全局 window.electronAPI 声明（src/main/types/electron.d.ts）不含 team 分组，
 * 沿用 ConfigDrawer.tsx（ProfilesConfigApi/SkillsConfigApi）与 OtherSettingsTab.tsx（WatchApi）
 * 的「局部类型 + as unknown as 断言」范式，运行时经 contextBridge 正常可达。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import {
  App as AntApp,
  Button,
  Flex,
  Input,
  Modal,
  Select,
  Switch,
  Table,
  Tag,
  Typography,
  theme,
} from 'antd';

import { PlusOutlined } from '@ant-design/icons';
import type { TeamRole } from '@shared/role-tools';

/** 人员列表项（字段与主进程 TeamMemberListItem 一一对应） */
interface TeamMemberListItem {
  /** SQLite 隐式 rowid，仅作列表渲染 key */
  rowId: number;
  nickname: string;
  roleType: number | null;
  /** 角色中文：1=执行者、2=审核者、3=研究者、4=实验员、5=设计师 */
  roleLabel: string;
  profession: string;
  duty: string;
  isMultiTaskParallel: boolean;
  /** 原始 status：1=启用、0=禁用、NULL=启用 */
  status: number | null;
  enabled: boolean;
  skillTags: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

/** 新增/修改表单载荷（对应主进程 TeamMemberInput） */
interface TeamMemberPayload {
  nickname: string;
  roleType: number;
  profession: string;
  duty: string;
  isMultiTaskParallel: boolean;
  enabled: boolean;
  skillTags: string[];
}

/** 人员专属沉淀技能清单条目（与主进程 RoleSkillSummary 字段一一对应） */
interface MemberRoleSkillItem {
  /** 技能目录名（skill.yaml 所在目录名） */
  dirName: string;
  /** 技能名称（skill.yaml 的 name） */
  name: string;
  /** 适用条件（skill.yaml 的 applicable_conditions） */
  applicableConditions: string;
  /** 技能目录绝对路径 */
  skillDir: string;
}

/** 人员管理 IPC 局部类型（preload 已暴露 team 六方法） */
interface TeamApi {
  list: () => Promise<{ members: TeamMemberListItem[] }>;
  create: (params: TeamMemberPayload) => Promise<{ member: TeamMemberListItem }>;
  update: (params: TeamMemberPayload & { originalNickname: string }) => Promise<{ member: TeamMemberListItem }>;
  delete: (params: { nickname: string }) => Promise<{ nickname: string }>;
  listSkillTags: () => Promise<{ tags: string[] }>;
  listMemberSkills: (nickname: string) => Promise<{ skills: MemberRoleSkillItem[] }>;
}

/** 单个人员可绑定的基础技能标签数量上限（与主进程 MAX_TEAM_MEMBER_SKILL_TAG_COUNT 一致） */
const MAX_SKILL_TAG_COUNT = 20;

/** 表格本体最小高度（px）：表头 + 数据区的保底高度，0/1 行数据时表格本体仍是一块完整区域，而不是一条「表头 + 一行」 */
const IPC_ERROR_PREFIX_RE = /^(?:Error invoking remote method '[^']*':\s*)?(?:Error:\s*)*/;

/** 把 IPC 异常转成可直接展示的中文文案 */
function toReadableError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const stripped = raw.replace(IPC_ERROR_PREFIX_RE, '').trim();
  return stripped || fallback;
}

export function TeamManagementTab({ active }: { active: boolean }): ReactElement {
  const [roles, setRoles] = useState<TeamRole[]>([]);
  const { token } = theme.useToken();
  const { message: antdMessage, modal: antdModal } = AntApp.useApp();
  const [query, setQuery] = useState('');
  const [state, setState] = useState('all');
  const [changing, setChanging] = useState('');
  const teamApi = useMemo(
    () => (window as unknown as { electronAPI?: { team?: TeamApi } }).electronAPI?.team,
    [],
  );

  const [members, setMembers] = useState<TeamMemberListItem[]>([]);
  const [loading, setLoading] = useState(false);
  /** 可绑定的基础技能标签（主进程固定返回的内置基础技能集合 BUILTIN_EXECUTOR_TASK_TAGS） */
  const [skillTags, setSkillTags] = useState<string[]>([]);

  /** 新增/编辑弹框是否展开（新增与编辑共用同一弹框） */
  const [formOpen, setFormOpen] = useState(false);

  /** 编辑中的人员的原昵称（null=新增态） */
  const [editingNickname, setEditingNickname] = useState<string | null>(null);
  const [formNickname, setFormNickname] = useState('');
  const [formRoleType, setFormRoleType] = useState(1);
  const [formProfession, setFormProfession] = useState('');
  const [formDuty, setFormDuty] = useState('');
  const [formMultiTask, setFormMultiTask] = useState(true);
  const [formEnabled, setFormEnabled] = useState(true);
  const [formSkillTags, setFormSkillTags] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  /** 人员专属沉淀技能预览弹框（只读：技能名称 / 适用条件 / 目录名） */
  const [skillPreviewOpen, setSkillPreviewOpen] = useState(false);
  const [skillPreviewMember, setSkillPreviewMember] = useState('');
  const [skillPreviewSkills, setSkillPreviewSkills] = useState<MemberRoleSkillItem[]>([]);
  const [skillPreviewLoading, setSkillPreviewLoading] = useState(false);

  const loadMembers = useCallback(
    async () => {
      if (!teamApi) {
        antdMessage.error('人员管理接口不可用，请重启应用后重试');
        return;
      }
      setLoading(true);
      try {
        const result = await teamApi.list();
        setMembers(Array.isArray(result?.members) ? result.members : []);
      } catch (error) {
        antdMessage.error(`加载人员列表失败：${toReadableError(error, '未知错误')}`);
      } finally {
        setLoading(false);
      }
    },
    [teamApi, antdMessage],
  );

  const loadSkillTags = useCallback(async () => {
    if (!teamApi) {
      return;
    }
    try {
      const result = await teamApi.listSkillTags();
      setSkillTags(Array.isArray(result?.tags) ? result.tags : []);
    } catch (error) {
      antdMessage.error(`加载基础技能标签失败：${toReadableError(error, '未知错误')}`);
    }
  }, [teamApi, antdMessage]);

  // 挂载即拉取技能标签
  useEffect(() => {
    void loadSkillTags();
  }, [loadSkillTags]);

  useEffect(() => {
    if (!active) return;
    void loadMembers();
    let current = true;
    window.electronAPI.roles({ action: 'list' }).then(result => {
      if (current) setRoles(result.roles);
    }).catch(error => { if (current) antdMessage.error(toReadableError(error, '加载角色失败')); });
    return () => { current = false; };
  }, [active, loadMembers, antdMessage]);

  const resetForm = useCallback(() => {
    setEditingNickname(null);
    setFormNickname('');
    setFormRoleType(1);
    setFormProfession('');
    setFormDuty('');
    setFormMultiTask(true);
    setFormEnabled(true);
    setFormSkillTags([]);
  }, []);

  /** 关闭弹框并重置表单（弹框「取消」与保存成功后统一走这里） */
  const closeForm = useCallback(() => {
    setFormOpen(false);
    resetForm();
  }, [resetForm]);

  const startCreate = useCallback(() => {
    resetForm();
    // 新建前刷新技能标签选项，保证选项为实时返回值
    void loadSkillTags();
    setFormOpen(true);
  }, [resetForm, loadSkillTags]);

  const startEdit = useCallback(
    (record: TeamMemberListItem) => {
      setEditingNickname(record.nickname);
      setFormNickname(record.nickname);
      setFormRoleType(typeof record.roleType === 'number' ? record.roleType : 1);
      setFormProfession(record.profession);
      setFormDuty(record.duty);
      setFormMultiTask(record.isMultiTaskParallel);
      setFormEnabled(record.enabled);
      setFormSkillTags(record.skillTags);
      void loadSkillTags();
      setFormOpen(true);
    },
    [loadSkillTags],
  );

  const confirmDelete = useCallback(
    (record: TeamMemberListItem) => {
      if (!teamApi) {
        antdMessage.error('人员管理接口不可用，请重启应用后重试');
        return;
      }
      antdModal.confirm({
        title: '删除人员',
        content: `「${record.nickname}」将被删除，其基础技能标签绑定也会一并移除。确定删除吗？`,
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          try {
            await teamApi.delete({ nickname: record.nickname });
            antdMessage.success(`人员「${record.nickname}」已删除`);
            if (editingNickname === record.nickname) {
              closeForm();
            }
            await loadMembers();
          } catch (error) {
            antdMessage.error(`删除失败：${toReadableError(error, '未知错误')}`);
          }
        },
      });
    },
    [teamApi, antdModal, antdMessage, editingNickname, closeForm, loadMembers],
  );

  /**
   * 启停切换（操作列「启用/禁用」超链接）：
   * 主进程 updateTeamMember 用「input?.enabled !== false」判定，缺字段会被重置为「启用」，
   * 因此必须把 nickname / roleType / profession / duty / isMultiTaskParallel / enabled / skillTags / originalNickname
   * 共 8 个字段显式传齐；nickname 与 originalNickname 相同 → 不进入改名查重分支。
   */
  const toggleMemberEnabled = useCallback(
    async (record: TeamMemberListItem) => {
      if (!teamApi) {
        antdMessage.error('人员管理接口不可用，请重启应用后重试');
        return;
      }
      try {
        setChanging(record.nickname);
        await teamApi.update({
          nickname: record.nickname,
          roleType: typeof record.roleType === 'number' ? record.roleType : 1,
          profession: record.profession,
          duty: record.duty,
          isMultiTaskParallel: record.isMultiTaskParallel,
          enabled: !record.enabled,
          skillTags: record.skillTags,
          originalNickname: record.nickname,
        });
        antdMessage.success(`人员「${record.nickname}」已${record.enabled ? '禁用' : '启用'}`);
        await loadMembers();
      } catch (error) {
        antdMessage.error(`切换启用状态失败：${toReadableError(error, '未知错误')}`);
      } finally {
        setChanging('');
      }
    },
    [teamApi, antdMessage, loadMembers],
  );

  /** 打开人员专属沉淀技能预览（只读；主进程实时扫描 roles/<昵称>/skills） */
  const openSkillPreview = useCallback(
    async (record: TeamMemberListItem) => {
      if (!teamApi) {
        antdMessage.error('人员管理接口不可用，请重启应用后重试');
        return;
      }
      setSkillPreviewMember(record.nickname);
      setSkillPreviewSkills([]);
      setSkillPreviewOpen(true);
      setSkillPreviewLoading(true);
      try {
        const result = await teamApi.listMemberSkills(record.nickname);
        setSkillPreviewSkills(Array.isArray(result?.skills) ? result.skills : []);
      } catch (error) {
        antdMessage.error(`加载沉淀技能失败：${toReadableError(error, '未知错误')}`);
      } finally {
        setSkillPreviewLoading(false);
      }
    },
    [teamApi, antdMessage],
  );

  const handleSave = useCallback(async () => {
    if (!teamApi) {
      antdMessage.error('人员管理接口不可用，请重启应用后重试');
      return;
    }
    const nickname = formNickname.trim();
    if (!nickname) {
      antdMessage.error('请输入人员昵称');
      return;
    }
    setSaving(true);
    try {
      const payload: TeamMemberPayload = {
        nickname,
        roleType: formRoleType,
        profession: formProfession.trim(),
        duty: formDuty.trim(),
        isMultiTaskParallel: formMultiTask,
        enabled: formEnabled,
        skillTags: formSkillTags,
      };
      if (editingNickname) {
        const result = await teamApi.update({ ...payload, originalNickname: editingNickname });
        antdMessage.success(`人员「${result.member.nickname}」已保存`);
      } else {
        const result = await teamApi.create(payload);
        antdMessage.success(`人员「${result.member.nickname}」已新增`);
      }
      closeForm();
      await loadMembers();
    } catch (error) {
      antdMessage.error(toReadableError(error, editingNickname ? '保存人员失败' : '新增人员失败'));
    } finally {
      setSaving(false);
    }
  }, [
    teamApi,
    antdMessage,
    formNickname,
    formRoleType,
    formProfession,
    formDuty,
    formMultiTask,
    formEnabled,
    formSkillTags,
    editingNickname,
    closeForm,
    loadMembers,
  ]);

  /** 前端「昵称已存在」预提示（列表受关键字过滤影响，仅提示；最终以主进程事务内查重为准） */
  const nicknameDuplicate = useMemo(() => {
    const nickname = formNickname.trim();
    if (!nickname) {
      return false;
    }
    return members.some(
      (member) => member.nickname === nickname && member.nickname !== editingNickname,
    );
  }, [formNickname, members, editingNickname]);

  /** 技能标签下拉项：主进程选项 + 已选但当前不在选项中的历史标签（保证可见、可移除） */
  const skillTagOptions = useMemo(() => {
    const merged: string[] = [...skillTags];
    for (const tag of formSkillTags) {
      if (!merged.includes(tag)) {
        merged.push(tag);
      }
    }
    return merged.map((tag) => ({ value: tag, label: tag }));
  }, [skillTags, formSkillTags]);

  const filtered = useMemo(() => members.filter(m =>
    (state === 'all' || m.enabled === (state === 'enabled')) &&
    [m.nickname, m.roleLabel, m.profession, m.duty, ...(m.skillTags ?? [])]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase())), [members, query, state]);

  return (
    <div className="members">
      <Flex align="center" gap={10}>
        <Input.Search allowClear placeholder="搜索人员、职责或技能" value={query}
          onChange={e => setQuery(e.target.value)} />
        <Select value={state} aria-label="启用状态" onChange={setState} style={{ width: 152 }}
          options={[{ value: 'all', label: '全部人员' }, { value: 'enabled', label: '已启用' }, { value: 'disabled', label: '已停用' }]} />
        <Button type="primary" icon={<PlusOutlined />} onClick={startCreate}>新增人员</Button>
      </Flex>
      <Table<TeamMemberListItem>
        size="small" rowKey="rowId" loading={loading} showHeader={false}
        columns={[
          { key: 'member', render: (_, m) => <div className="member-summary">
            <Flex align="center" wrap gap={8}>
              <strong>{m.nickname}</strong><Tag>{m.roleLabel}</Tag>
              {m.profession && <span>{m.profession}</span>}
              <Typography.Text type="secondary">{m.isMultiTaskParallel ? '可并行' : '单任务'}</Typography.Text>
            </Flex>
            {m.duty && <Typography.Paragraph ellipsis={{ rows: 2, expandable: true, symbol: '展开' }}>{m.duty}</Typography.Paragraph>}
            <Flex wrap gap={4}>{m.skillTags?.map(tag => <Tag key={tag}>{tag}</Tag>)}</Flex>
            <Flex align="center" gap={8} wrap>
              <Button size="small" type="link" onClick={() => void openSkillPreview(m)}>沉淀技能</Button>
              <Button size="small" type="text" onClick={() => {
                startEdit(m);
                setEditingNickname(null);
                setFormNickname('');
                setFormEnabled(false);
              }}>以此新建</Button>
              <Button size="small" type="text" danger disabled={!!changing} onClick={() => confirmDelete(m)}>删除</Button>
            </Flex>
          </div> },
          { key: 'actions', width: 100, render: (_, m) => <Flex vertical gap={12} align="center">
            <Switch checkedChildren="启用" unCheckedChildren="停用" checked={m.enabled}
              loading={changing === m.nickname} disabled={!!changing} aria-label={'启用 ' + m.nickname}
              onChange={() => void toggleMemberEnabled(m)} />
            <Button size="small" disabled={!!changing} onClick={() => startEdit(m)}>编辑</Button>
          </Flex> },
        ]}
        dataSource={filtered}
        pagination={{ pageSize: 12, hideOnSinglePage: true, showSizeChanger: false }}
        style={{ marginTop: 12 }}
        locale={{
          emptyText: (
            <div style={{ padding: '56px 0' }}>{members.length ? '未找到匹配的人员' : '暂无人员'}</div>
          ),
        }}
      />

      <Modal
        open={formOpen}
        title={editingNickname ? `编辑人员：${editingNickname}` : '新增人员'}
        onCancel={closeForm}
        footer={
          <Flex justify="flex-end" gap={8}>
            <Button onClick={closeForm}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void handleSave()}>
              {editingNickname ? '保存修改' : '新增'}
            </Button>
          </Flex>
        }
      >
        <Flex vertical gap={16}>
          <Flex vertical gap={4}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              <span style={{ color: token.colorError, marginRight: 4 }}>*</span>人员昵称
            </Typography.Text>
            <Input
              placeholder="如：小周"
              value={formNickname}
              onChange={(event) => setFormNickname(event.target.value)}
              maxLength={32}
              showCount
              status={nicknameDuplicate ? 'error' : undefined}
            />
            {nicknameDuplicate ? (
              <Typography.Paragraph type="danger" style={{ fontSize: 12, margin: 0 }}>
                人员昵称「{formNickname.trim()}」已存在，请更换。
              </Typography.Paragraph>
            ) : null}
          </Flex>

          <Flex vertical gap={4}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              角色类型
            </Typography.Text>
            <Select
              value={formRoleType}
              onChange={(value: number) => setFormRoleType(value)}
              aria-label="角色类型"
              options={roles.map(role => ({ value: role.id, label: role.name, count: role.toolCount }))}
              optionRender={({ data }) => <Flex justify="space-between" gap={8}>
                <span>{data.label}</span>
                {!!data.count && <Typography.Text type="secondary">{data.count} 个 MCP 工具</Typography.Text>}
              </Flex>}
              style={{ width: '100%' }}
            />
          </Flex>

          <Flex vertical gap={4}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              职业
            </Typography.Text>
            <Input
              placeholder="如：前端工程师 / 数据分析师"
              value={formProfession}
              onChange={(event) => setFormProfession(event.target.value)}
              maxLength={64}
              showCount
            />
          </Flex>

          <Flex vertical gap={4}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              职责
            </Typography.Text>
            <Input.TextArea
              placeholder="该成员的职责描述"
              value={formDuty}
              onChange={(event) => setFormDuty(event.target.value)}
              maxLength={500}
              showCount
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </Flex>

          <Flex gap={24} wrap="wrap">
            <Flex align="center" gap={8}>
              <Typography.Text type="secondary">启用人员</Typography.Text>
              <Switch aria-label="启用人员" checked={formEnabled} onChange={setFormEnabled} />
            </Flex>
            <Flex align="center" gap={8}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                是否支持多任务并行
              </Typography.Text>
              <Switch
                checked={formMultiTask}
                onChange={setFormMultiTask}
                checkedChildren="是"
                unCheckedChildren="否"
              />
            </Flex>
          </Flex>

          <Flex vertical gap={4}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              基础技能标签
            </Typography.Text>
            <Select
              mode="multiple"
              allowClear
              style={{ width: '100%' }}
              placeholder="选择要绑定的基础技能标签"
              value={formSkillTags}
              onChange={(value: string[]) => setFormSkillTags(value)}
              options={skillTagOptions}
              maxTagCount="responsive"
              notFoundContent="暂无可选技能标签"
            />
          </Flex>
        </Flex>
      </Modal>

      <Modal
        open={skillPreviewOpen}
        title={`人员专属技能：${skillPreviewMember}`}
        onCancel={() => setSkillPreviewOpen(false)}
        width={640}
        footer={
          <Flex justify="flex-end">
            <Button onClick={() => setSkillPreviewOpen(false)}>关闭</Button>
          </Flex>
        }
      >
        {skillPreviewLoading ? (
          <div style={{ padding: '32px 0', textAlign: 'center', color: token.colorTextSecondary }}>
            加载中…
          </div>
        ) : skillPreviewSkills.length === 0 ? (
          <div style={{ padding: '32px 0', textAlign: 'center', color: token.colorTextSecondary }}>
            该人员暂无沉淀技能
          </div>
        ) : (
          <Flex vertical gap={12}>
            {skillPreviewSkills.map((skill) => (
              <div
                key={skill.dirName}
                style={{ padding: 12, border: `1px solid ${token.colorBorderSecondary}`, borderRadius: 6 }}
              >
                <Typography.Text strong>{skill.name}</Typography.Text>
                <Typography.Paragraph
                  type="secondary"
                  style={{ fontSize: 12, margin: '2px 0 0' }}
                >
                  {skill.applicableConditions}
                </Typography.Paragraph>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  技能目录：{skill.dirName}
                </Typography.Text>
              </div>
            ))}
          </Flex>
        )}
      </Modal>
    </div>
  );
}
