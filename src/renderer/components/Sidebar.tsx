import { memo, useMemo, useState } from 'react';
import { App, Button, Dropdown, Input, Modal, Select, Tabs } from 'antd';
import {
  FolderOutlined, FolderAddOutlined, ClearOutlined, DatabaseOutlined, DeleteOutlined, EditOutlined, HddOutlined,
  MessageOutlined, MoreOutlined, PlusOutlined, SearchOutlined, SettingOutlined, TeamOutlined,
} from '@ant-design/icons';
import type { ConversationListItem } from '../hooks/useChat';

import { isAbsoluteDirectory } from '@shared/project-ssh';
import { ProjectDirectoryPanel } from './ProjectDirectoryPanel';
import type { RootAccess } from '../hooks/useProjectRoot';
import { DockTitle } from './DockLayout';
import { ProjectEditor, type ProjectDetails } from './ProjectEditor';
import type { useProjects } from '../hooks/useProjects';

const logo = new URL('../../../resources/icon.png', import.meta.url).href;
export type SidebarConversation = ConversationListItem;
export type SettingsTab = 'model' | 'roles' | 'other' | 'team' | 'memory';

interface SidebarProps {
  access: RootAccess;
  workspace: ReturnType<typeof useProjects>;
  conversations: SidebarConversation[];
  activeConversationId: string | null;
  onBrowse: (projectId: string, remote: boolean) => void;
  onSelectProject: (id: string) => void;
  historyReady: boolean;
  onHistory: () => void;
  directory: 'local' | 'ssh' | null;
  activeMode?: 'local' | 'ssh';
  onInsert?: (path: string) => void;
  onNewChat: () => void;
  onSwitchConversation: (id: string) => void;
  onRemoveConversation: (id: string) => void;
  onRename: (id: string, title: string) => Promise<boolean>;
  onCleanupClick: () => void;
  onSearch: () => void;
  onSettings: (tab: SettingsTab) => void;
}

const groupNames = ['今天', '昨天', '近 7 天', '近 30 天', '更早', '时间未知'];

function dayNumber(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function groupIndex(date: Date, today: number) {
  const days = today - dayNumber(date);
  if (!Number.isFinite(days)) return 5;
  return days <= 0 ? 0 : days === 1 ? 1 : days < 7 ? 2 : days < 30 ? 3 : 4;
}

export const Sidebar = memo(function Sidebar({
  conversations, activeConversationId, onNewChat, onSwitchConversation, onRemoveConversation,
  onRename, onCleanupClick, onSearch, onSettings, workspace, onBrowse, onHistory, onSelectProject, historyReady,
  directory, activeMode, onInsert, access,
}: SidebarProps) {
  const { modal, message } = App.useApp();
  const [renameId, setRenameId] = useState('');
  const [title, setTitle] = useState('');
  const [runningOnly, setRunningOnly] = useState(false);
  const { projects, owner, filter, setFilter, update, assign, remove } = workspace;
  const project = projects.find(p => p.id === filter);
  const hasLocal = !!project && isAbsoluteDirectory(project.path);
  const folder = directory === 'ssh' ? project?.ssh : directory === 'local' && hasLocal ? project?.path : undefined;
  const [editor, setEditor] = useState<ProjectDetails | null>(null);
  const [limit, setLimit] = useState(50);
  const filtered = useMemo(() => !filter ? conversations :
    conversations.filter(c => (owner.get(c.id)?.id ?? 'none') === filter), [conversations, owner, filter]);
  const running = filtered.filter(c => c.isRunning).length;
  const { groups, more } = useMemo(() => {
    const today = dayNumber(new Date());
    const result = groupNames.map(() => [] as SidebarConversation[]);
    let count = 0;
    for (const item of filtered) {
      if (runningOnly && !item.isRunning) continue;
      if (++count > limit && item.id !== activeConversationId) continue;
      result[groupIndex(new Date(item.updatedAt || item.createdAt), today)].push(item);
    }
    return { groups: result, more: count > limit };
  }, [filtered, runningOnly, activeConversationId, limit]);

  const rename = async () => {
    if (!title.trim() || !renameId) return;
    if (await onRename(renameId, title.trim())) setRenameId('');
    else message.error('未能重命名对话');
  };

  const history = <>
      <div className="history-heading">
        {!project && <span>历史对话</span>}
        <button aria-pressed={runningOnly} onClick={() => setRunningOnly(v => !v)}
          title={runningOnly ? '显示全部对话' : '只看执行中的对话'}>
          <i className="state-dot" />执行中 {running}
        </button>
        <Button size="small" type="text" icon={<ClearOutlined />} title="清理对话"
          aria-label="清理对话" onClick={onCleanupClick} />
      </div>
      <nav className="history-list" aria-label="历史对话">
        {!groups.some(g => g.length) && (
          <div className="history-empty">{runningOnly ? '暂无执行中的对话' : project ? '此项目暂无对话' : '暂无历史对话'}</div>
        )}
        {groups.map((items, index) => items.length > 0 && (
          <section key={groupNames[index]}>
            <h3>{groupNames[index]}</h3>
            {items.map(item => {
              const name = item.title?.trim() || '未命名对话';
              const group = !filter && owner.get(item.id)?.name;
              return (
                <div key={item.id} className="conversation-row" data-active={activeConversationId === item.id}>
                  <button className="conversation-open" title={group ? name + ' · ' + group : name}
                    aria-current={activeConversationId === item.id ? 'page' : undefined}
                    onClick={() => onSwitchConversation(item.id)}>
                    {item.isRunning ? <i className="state-dot active" aria-label="执行中" /> : <MessageOutlined />}
                    <span>{name}{group && <small className="conversation-project">{group}</small>}</span>
                  </button>
                  <Dropdown trigger={['click']} menu={{
                    items: [
                      { key: 'rename', label: '重命名', icon: <EditOutlined /> },
                      { key: 'move', disabled: !projects.length, label: '归入项目', icon: <FolderOutlined />, children: [
                        ...projects.map(p => ({ key: p.id, label: p.name, disabled: owner.get(item.id)?.id === p.id || (!p.ssh && !isAbsoluteDirectory(p.path)) })),
                        { key: 'none', label: '移出项目', disabled: !owner.has(item.id) },
                      ] },
                      { key: 'delete', label: '删除对话', icon: <DeleteOutlined />, danger: true, disabled: item.isRunning },
                    ],
                    onClick: ({ key }) => {
                      if (key === 'rename') {
                        setTitle(name);
                        setRenameId(item.id);
                      } else if (key !== 'delete') {
                        if (assign(item.id, key === 'none' ? '' : key) && filter && item.id === activeConversationId) {
                          setFilter(key);
                          setRunningOnly(false);
                        }
                      } else {
                        modal.confirm({
                          title: '删除对话？', content: name, okText: '删除', cancelText: '取消',
                          okButtonProps: { danger: true }, onOk: () => onRemoveConversation(item.id),
                        });
                      }
                    },
                  }}>
                    <Button type="text" size="small" className="row-menu" aria-label={name + '的更多操作'} icon={<MoreOutlined />} />
                  </Dropdown>
                </div>
              );
            })}
          </section>
        ))}
        {more && <Button block type="text" onClick={() => setLimit(v => v + 50)}>显示更多对话</Button>}
      </nav>
  </>;

  return (
    <aside className="workspace-sidebar" aria-label="对话导航">
      <DockTitle pane="sidebar" className="brand"><img src={logo} draggable={false} alt="" />Delepi</DockTitle>
      <div className="nav-actions">
        <Button type="primary" block aria-label="新建对话" icon={<PlusOutlined />} onClick={onNewChat} title={project ? '在「' + project.name + '」中新建对话' : '新建对话'}>新建对话</Button>
        <button className="nav-item" onClick={onSearch}>
          <SearchOutlined />快速查找<kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
        </button>
      </div>
      <div className="project-filter">
        <FolderOutlined />
        <Select aria-label="切换项目" value={filter} variant="borderless" disabled={!historyReady} loading={!historyReady}
          onChange={id => {
            const next = projects.find(p => p.id === id);
            setRunningOnly(false);
            setLimit(50);
            onSelectProject(id);
            if (next && !isAbsoluteDirectory(next.path) && !next.ssh) setEditor(next);
          }}
          options={[{ value: '', label: '全部项目' }, { value: 'none', label: '未归类' },
            ...projects.map(p => ({ value: p.id, label: p.name }))]} />
        {project && <Dropdown trigger={['click']} menu={{
          items: [{ key: 'edit', label: '编辑项目' }, { key: 'delete', label: '删除项目', danger: true }],
          onClick: ({ key }) => {
            if (key === 'edit') setEditor(project);
            else modal.confirm({ title: '删除「' + project.name + '」？', content: '保留所有对话和本地文件。',
              okText: '删除项目', okButtonProps: { danger: true }, onOk: () => remove(project.id) });
          },
        }}><Button type="text" size="small" icon={<MoreOutlined />} aria-label="项目管理" /></Dropdown>}
        <Button type="text" size="small" icon={<FolderAddOutlined />} title="新建项目" aria-label="新建项目"
          onClick={() => setEditor({ id: '', name: '', path: '' })} />
      </div>
      {workspace.unavailable && <div role="alert">无法读取项目，已显示全部对话</div>}
      {!project ? history : <Tabs className="project-tabs" size="small" centered
        activeKey={directory ? 'directory' : 'history'}
        onChange={key => key === 'history' ? onHistory() :
          onBrowse(project.id, !!project.ssh && (!hasLocal || activeMode === 'ssh' && project.ids.includes(activeConversationId ?? '')))}
        items={[
          { key: 'history', label: '历史对话', children: history },
          { key: 'directory', label: '项目文件', children: folder
            ? <ProjectDirectoryPanel key={JSON.stringify([project.id, folder])} projectId={project.id} target={folder}
                access={access} onEdit={() => setEditor(project)}
                onInsert={onInsert} onSelectMode={hasLocal && project.ssh ? mode => onBrowse(project.id, mode) : undefined} />
            : <Button type="link" onClick={() => setEditor(project)}>设置项目目录</Button> },
        ]} />}
      <div className="sidebar-footer">
        <button className="nav-item" onClick={() => onSettings('team')}><TeamOutlined />人员与技能</button>
        <button className="nav-item" onClick={() => onSettings('memory')}><DatabaseOutlined />记忆管理</button>
        <button className="nav-item" onClick={() => onSettings('model')}><SettingOutlined />设置</button>
        <div className="local-note" title="对话记录保存在本机。执行时仍会调用配置的模型服务。"><HddOutlined />对话保存在本机</div>
      </div>
      {editor && <ProjectEditor initial={editor} onCancel={() => setEditor(null)}
        onSave={value => {
          const id = update(value.id, value.name, value.path, value.ssh);
          if (id) {
            const targets = [value.path, value.ssh].filter(target => !!target);
            void Promise.all(targets.map(target =>
              window.electronAPI.projectFiles.versions({ action: 'init', target: target! })
            )).then(results => {
              if (results.some(result => result && 'error' in result)) message.warning('项目已保存，版本库将在首次使用时重试');
            }).catch(() => message.warning('项目已保存，版本库将在首次使用时重试'));
            if (value.id) onBrowse(id, !!value.ssh && (!value.path || directory === 'ssh'));
            else onSelectProject(id);
            setEditor(null);
            setRunningOnly(false);
          }
          return !!id;
        }} />}
      <Modal title="重命名对话" open={Boolean(renameId)} okText="保存" cancelText="取消"
        okButtonProps={{ disabled: !title.trim() }} onOk={rename} onCancel={() => setRenameId('')} destroyOnHidden>
        <Input value={title} autoFocus maxLength={28} onChange={event => setTitle(event.target.value)}
          onPressEnter={event => { if (!event.nativeEvent.isComposing) void rename(); }} />
      </Modal>
    </aside>
  );
});
