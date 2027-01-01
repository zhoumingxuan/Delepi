import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { App, Button, Dropdown, Input, Modal, Select, Tabs, Tooltip } from 'antd';
import {
  FolderOutlined, FolderAddOutlined, ClearOutlined, DatabaseOutlined, DeleteOutlined, EditOutlined, HddOutlined,
  MessageOutlined, MoreOutlined, PlusOutlined, SearchOutlined, SettingOutlined, TeamOutlined,
} from '@ant-design/icons';
import type { ConversationListItem } from '../hooks/useChat';

import { isAbsoluteDirectory, targetKey } from '@shared/project-ssh';
import { projectUploads } from '../lib/project-uploads';
import { createDirectoryReader } from '../lib/directory-reader';
import { ProjectDirectoryPanel } from './ProjectDirectoryPanel';
import type { RootAccess } from '../hooks/useProjectRoot';
import { DockTitle } from './DockLayout';
import { confirmGitInit } from './GitTimeline';
import { ProjectEditor, type ProjectDetails } from './ProjectEditor';
import type { useProjects } from '../hooks/useProjects';

const logo = new URL('../assets/delepi.svg', import.meta.url).href;
export type SidebarConversation = ConversationListItem;
export type SettingsTab = 'model' | 'assistant' | 'roles' | 'other' | 'team' | 'memory';

interface SidebarProps {
  searchRequest?: import('./ProjectSearch').SearchRequest;
  access: RootAccess;
  workspace: ReturnType<typeof useProjects>;
  conversations: SidebarConversation[];
  activeConversationId: string | null;
  onBrowse: (projectId: string, remote: boolean) => void;
  onSelectProject: (id: string) => void;
  filter: string;
  selectHistory: (scope: string) => Promise<SidebarConversation[] | undefined>;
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

// 列表对账会返回新对象。按每行实际展示和操作所需的字段复用菜单及按钮。
const ConversationRow = memo(function ConversationRow({
  id, name, group, projectId, active, running, waiting, projects, onSwitchConversation, onMenu,
}: {
  id: string; name: string; group: string | null; projectId: string | null;
  active: boolean; running: boolean; waiting: boolean;
  projects: SidebarProps['workspace']['projects'];
  onSwitchConversation: SidebarProps['onSwitchConversation'];
  onMenu: (key: string, id: string, name: string, active: boolean) => void;
}) {
  return (
    <div className="conversation-row" data-active={active}>
      <button className="conversation-open" title={group ? name + ' · ' + group : name}
        aria-current={active ? 'page' : undefined}
        onClick={() => onSwitchConversation(id)}>
        {waiting ? <i className="state-dot waiting" /> :
          running ? <i className="state-dot active" aria-label="执行中" /> : <MessageOutlined />}
        <span className="conversation-label">{name}
          {(group || waiting) && <small className="conversation-project">
            {group && <span>{group}</span>}
            {waiting && <span className="conversation-waiting">等待确认</span>}
          </small>}
        </span>
      </button>
      <Dropdown trigger={['click']} menu={{
        items: [
          { key: 'rename', label: '重命名', icon: <EditOutlined /> },
          { key: 'move', disabled: !projects.length, label: '归入项目', icon: <FolderOutlined />, children: [
            ...projects.map(p => ({ key: p.id, label: p.name, disabled: projectId === p.id || (p.isLocal ? !isAbsoluteDirectory(p.path) : !p.ssh) })),
            { key: 'none', label: '移出项目', disabled: !projectId },
          ] },
          { key: 'delete', label: '删除对话', icon: <DeleteOutlined />, danger: true, disabled: running },
        ],
        onClick: ({ key }) => onMenu(key, id, name, active),
      }}>
        <Button type="text" size="small" className="row-menu" aria-label={name + '的更多操作'} icon={<MoreOutlined />} />
      </Dropdown>
    </div>
  );
});

export const Sidebar = memo(function Sidebar({
  conversations, activeConversationId, onNewChat, onSwitchConversation, onRemoveConversation,
  onRename, onCleanupClick, onSearch, onSettings, workspace, onBrowse, onHistory, onSelectProject, historyReady,
  directory, activeMode, onInsert, access, filter, selectHistory, searchRequest,
}: SidebarProps) {
  const { modal, message } = App.useApp();
  const [renameId, setRenameId] = useState('');
  const [title, setTitle] = useState('');
  const [runningOnly, setRunningOnly] = useState(false);
  const { projects, byId, update, assign, remove } = workspace;
  const project = byId.get(filter);
  const hasLocal = !!project && isAbsoluteDirectory(project.path);
  const remote = project?.isLocal === false;
  const ssh = remote ? project.ssh : undefined;
  const remoteReader = useMemo(() => ssh && createDirectoryReader(ssh), [project?.id, ssh]);
  useEffect(() => {
    if (!ssh || !remoteReader) return;
    const current = targetKey({ kind: 'ssh', projectId: filter, ssh });
    return projectUploads.onComplete(({ projectId, target, relative }) => {
      if (current === targetKey({ kind: 'ssh', projectId, ssh: target })) remoteReader.uploaded(relative);
    });
  }, [filter, ssh, remoteReader]);
  const folder = directory === 'ssh' ? ssh : directory === 'local' && hasLocal ? project?.path : undefined;
  const [editor, setEditor] = useState<{ initial: ProjectDetails; focusDirectory?: 'local' | 'ssh' }>();
  const changeDirectory = useCallback(() => {
    if (project && directory) setEditor({ initial: project, focusDirectory: directory });
  }, [project, directory]);
  const selectMode = useCallback((remote: boolean) => { if (filter) onBrowse(filter, remote); }, [filter, onBrowse]);
  const [limit, setLimit] = useState(50);
  const running = conversations.filter(c => c.isRunning).length;
  const activity = conversations.some(c => c.isRunning && c.awaitingAnswer) ? '进行中' : '执行中';
  const { groups, more } = useMemo(() => {
    const today = dayNumber(new Date());
    const result = groupNames.map(() => [] as SidebarConversation[]);
    let count = 0;
    for (const item of conversations) {
      if (runningOnly && !item.isRunning) continue;
      if (++count > limit && item.id !== activeConversationId) continue;
      result[groupIndex(new Date(item.updatedAt || item.createdAt), today)].push(item);
    }
    return { groups: result, more: count > limit };
  }, [conversations, runningOnly, activeConversationId, limit]);

  const rename = async () => {
    if (!title.trim() || !renameId) return;
    if (await onRename(renameId, title.trim())) setRenameId('');
    else message.error('未能重命名对话');
  };

  const onMenu = useCallback(async (key: string, id: string, name: string, active: boolean) => {
    if (key === 'rename') {
      setTitle(name);
      setRenameId(id);
    } else if (key !== 'delete') {
      if (!await assign(id, key === 'none' ? '' : key)) return;
      const follow = filter && active;
      await selectHistory(follow ? key : filter);
      if (follow) setRunningOnly(false);
    } else {
      modal.confirm({
        title: '删除对话？', content: name, okText: '删除', cancelText: '取消',
        okButtonProps: { danger: true }, onOk: () => onRemoveConversation(id),
      });
    }
  }, [assign, filter, modal, onRemoveConversation, selectHistory]);

  const history = <>
      <div className="history-heading">
        {!project && <span>历史对话</span>}
        <button aria-pressed={runningOnly} onClick={() => setRunningOnly(v => !v)}
          title={runningOnly ? '显示全部对话' : `只看${activity}的对话`}>
          <i className="state-dot" />{activity} {running}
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
            {items.map(item => (
              <ConversationRow key={item.id} id={item.id} name={item.title?.trim() || '未命名对话'}
                group={filter ? null : item.projectName} projectId={item.projectId} active={activeConversationId === item.id}
                running={item.isRunning} waiting={!!(item.isRunning && item.awaitingAnswer)}
                projects={projects} onSwitchConversation={onSwitchConversation} onMenu={onMenu} />
            ))}
          </section>
        ))}
        {more && <Button block type="text" onClick={() => setLimit(v => v + 50)}>显示更多对话</Button>}
      </nav>
  </>;

  return (
    <aside className="workspace-sidebar" aria-label="对话导航">
      <DockTitle pane="sidebar" className="brand"><img src={logo} draggable={false} alt="" />Delepi</DockTitle>
      <div className="nav-actions">
        <Button type="primary" block aria-label="新建对话" icon={<PlusOutlined />} disabled={remote && !ssh}
          onClick={() => { if (remote) setRunningOnly(false); onNewChat(); }}
          title={remote && !ssh ? '请先设置远端连接' : project ? '在「' + project.name + '」中新建对话' : '新建对话'}>新建对话</Button>
        <Button type="text" block className="nav-item" onClick={onSearch} aria-label="查找对话" title="按对话标题或项目名查找对话">
          <MessageOutlined />查找对话<kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
        </Button>
      </div>
      <div className="project-filter">
        {!project && <FolderOutlined />}
        <Select aria-label="切换项目" value={filter} variant="borderless" styles={{ popup: { root: { minWidth: 'min(20em, 90vw)' } } }}
          disabled={!historyReady || workspace.loading} loading={!historyReady || workspace.loading}
          onChange={id => {
            const next = projects.find(p => p.id === id);
            setRunningOnly(false);
            setLimit(50);
            onSelectProject(id);
            if (next && (next.isLocal ? !isAbsoluteDirectory(next.path) : !next.ssh)) setEditor({ initial: next });
          }}
          options={[{ value: '', label: '全部项目' }, { value: 'none', label: '未归类' },
            ...projects.map(p => ({ value: p.id, label: p.name }))]} />
        {project && <Tooltip title="编辑项目" trigger={['hover', 'focus']}>
          <Button type="text" size="small" icon={<EditOutlined />} aria-label="编辑项目" onClick={() => setEditor({ initial: project })} />
        </Tooltip>}
        <Tooltip title="新建项目" trigger={['hover', 'focus']}>
          <Button type="text" size="small" icon={<FolderAddOutlined />} aria-label="新建项目" disabled={workspace.loading || !!workspace.unavailable}
            onClick={() => setEditor({ initial: { id: '', name: '', path: '', isLocal: true } })} />
        </Tooltip>
        {project && <Dropdown trigger={['click']} menu={{
          items: [{ key: 'edit', label: '编辑项目' }, { key: 'delete', label: '删除项目', danger: true }],
          onClick: ({ key }) => {
            if (key === 'edit') setEditor({ initial: project });
            else modal.confirm({ title: '删除「' + project.name + '」？',
              content: projectUploads.busyFor(project.id) ? '将取消该项目未完成的文件传输。所有对话和本地文件都会保留。' : '保留所有对话和本地文件。',
              okText: '删除项目', okButtonProps: { danger: true }, onOk: async () => {
                if (!await remove(project.id)) return;
                projectUploads.projectRemoved(project.id);
                await selectHistory('');
              } });
          },
        }}><Button type="text" size="small" icon={<MoreOutlined />} aria-label="项目管理" title="项目管理" /></Dropdown>}
      </div>
      {workspace.unavailable && <div role="alert">{workspace.unavailable}
        <Button type="link" size="small" onClick={workspace.reload}>重试</Button></div>}
      {!project ? history : <Tabs className="project-tabs" size="small" centered
        activeKey={directory ? 'directory' : 'history'}
        onChange={key => key === 'history' ? onHistory() :
          onBrowse(project.id, remote && (!hasLocal || activeMode !== 'local'))}
        items={[
          { key: 'history', label: '历史对话', children: history },
          { key: 'directory', label: '项目文件', children: folder
            ? <ProjectDirectoryPanel key={JSON.stringify([project.id, folder])} projectId={project.id} projectName={project.name} target={folder}
                remoteReader={remoteReader} access={access} searchRequest={searchRequest} onChangeDirectory={changeDirectory}
                onInsert={onInsert} onSelectMode={hasLocal && ssh ? selectMode : undefined} />
            : <Button type="link" onClick={changeDirectory}>设置项目目录</Button> },
        ]} />}
      <div className="sidebar-footer">
        <button className="nav-item" onClick={() => onSettings('team')}><TeamOutlined />人员与技能</button>
        <button className="nav-item" onClick={() => onSettings('memory')}><DatabaseOutlined />记忆管理</button>
        <button className="nav-item" onClick={() => onSettings('model')}><SettingOutlined />设置</button>
        <div className="local-note" title="对话记录保存在本机。执行时仍会调用配置的模型服务。"><HddOutlined />对话保存在本机</div>
      </div>
      {editor && <ProjectEditor {...editor} onCancel={() => setEditor(undefined)}
        onSave={async (value, initGit) => {
          const id = await update(value);
          if (id) {
            const target = value.isLocal ? value.path : value.ssh;
            if (!value.id && initGit && target) {
              try { await confirmGitInit(target, modal); }
              catch (err) { message.warning('项目已保存，' + (err instanceof Error ? err.message : '可在“更改”中重试建仓')); }
            }
            if (value.id) {
              await selectHistory(id);
              const previous = editor.initial;
              const remoteChanged = !value.isLocal && (previous.isLocal || previous.ssh?.directory !== value.ssh?.directory);
              if (remoteChanged || previous.path !== value.path || previous.isLocal !== value.isLocal) {
                onBrowse(id, remoteChanged);
              }
            } else onSelectProject(id);
            setEditor(undefined);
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
