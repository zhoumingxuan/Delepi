import { useState } from 'react';
import { ResumeEditor } from './EditorWorkspace';
import { Button, Dropdown, Input, Modal } from 'antd';
import {
  ApartmentOutlined, CodeOutlined, DownOutlined, MenuFoldOutlined,
  MenuUnfoldOutlined, PlusOutlined, SearchOutlined, SettingOutlined,
} from '@ant-design/icons';
import type { SidebarConversation } from './Sidebar';
import type { Project } from '../hooks/useProjects';

export type Panel = 'tasks';

interface HeaderProps {
  title: string;
  project: string;
  onProject: () => void;
  onOpenTerminal?: () => void;
  model: string;
  isRunning: boolean;
  collapsed: boolean;
  panel: Panel | null;
  onMenuClick: () => void;
  onSettingsClick: () => void;
  onSearch: () => void;
  onNewChat: () => void;
  onLocalChat?: () => void;
  onPanel: (panel: Panel) => void;
}

export function ChatHeader(props: HeaderProps) {
  const { collapsed, project, title, model, panel, onPanel } = props;
  const toggle = collapsed ? '展开侧栏' : '收起侧栏';
  return <header className="workspace-header">
    <Button type="text" icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
      aria-label={toggle} title={toggle + ' (Ctrl+B)'} onClick={props.onMenuClick} />
    {collapsed && <>
      {props.onLocalChat ? <Dropdown trigger={['click']} menu={{ items: [
        { key: 'remote', label: '远端新建对话', onClick: props.onNewChat },
        { key: 'local', label: '本机新建对话', onClick: props.onLocalChat },
      ] }}><Button type="text" icon={<PlusOutlined />} title="新建对话" aria-label="新建对话" /></Dropdown>
        : <Button type="text" icon={<PlusOutlined />} title="新建对话" aria-label="新建对话" onClick={props.onNewChat} />}
      <Button type="text" icon={<SearchOutlined />} title="快速查找" aria-label="快速查找" onClick={props.onSearch} />
    </>}
    <div className="workspace-title" title={[project, title].filter(Boolean).join(' / ')}>
      {project && <><button className="project-link" title={'查看项目文件 · ' + project}
        onClick={props.onProject}>{project}</button><span> / </span></>}{title}
    </div>
    {props.isRunning && <span className="run-state" role="status"><i className="state-dot active" />执行中</span>}
    {model && <Button className="model-switch" type="text" title={'模型方案 · ' + model}
      onClick={props.onSettingsClick}><span>{model}</span><DownOutlined /></Button>}
    <div className="panel-actions">
      <ResumeEditor />
      {props.onOpenTerminal && <Button type="text" title="打开终端窗口" aria-label="打开终端窗口"
        icon={<CodeOutlined />} onClick={props.onOpenTerminal}><span className="terminal-label">打开终端窗口</span></Button>}
      <Button type="text" aria-pressed={panel === 'tasks'} icon={<ApartmentOutlined />}
        onClick={() => onPanel('tasks')}>任务</Button>
      {collapsed && <Button type="text" icon={<SettingOutlined />} aria-label="设置" title="设置" onClick={props.onSettingsClick} />}
    </div>
  </header>;
}

interface QuickProps {
  conversations: SidebarConversation[];
  projects: Project[];
  commands: { label: string; run: () => void }[];
  onSelect: (id: string) => void;
  onClose: () => void;
}

export function QuickOpen({ conversations, projects, commands, onSelect, onClose }: QuickProps) {
  const [text, setText] = useState('');
  const [index, setIndex] = useState(0);
  const query = text.trim().toLocaleLowerCase();
  const options = commands.filter(c => c.label.toLocaleLowerCase().includes(query))
    .map(c => ({ ...c, id: c.label, info: '操作' }));
  const owners = new Map(projects.flatMap(p => p.ids.map(id => [id, p.name] as const)));
  for (const item of conversations) {
    if (options.length >= 40) break;
    const label = item.title?.trim() || '未命名对话';
    const info = [owners.get(item.id), (item.updatedAt || item.createdAt)?.slice(0, 10)]
      .filter(Boolean).join(' · ');
    if ((label + ' ' + info).toLocaleLowerCase().includes(query)) {
      options.push({ id: item.id, label, info, run: () => onSelect(item.id) });
    }
  }
  const select = (i: number) => {
    if (!options[i]) return;
    onClose();
    options[i].run();
  };
  return <Modal open onCancel={onClose} footer={null} closable={false} width={580} className="quick-open">
    <Input autoFocus prefix={<SearchOutlined />} variant="borderless" value={text}
      aria-label="快速查找" placeholder="搜索对话、项目或操作" onChange={e => { setText(e.target.value); setIndex(0); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || !options.length) return;
        if (e.key === 'Enter') select(index);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const next = (index + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
          setIndex(next);
          document.getElementById('quick-' + next)?.scrollIntoView({ block: 'nearest' });
        }
      }} />
    <div className="quick-list">
      {options.length ? options.map((item, i) => <button key={item.id} id={'quick-' + i}
        data-active={i === index} onClick={() => select(i)}>
        <span>{item.label}</span><small>{item.info}</small>
      </button>) : <div className="history-empty">未找到匹配项</div>}
    </div>
    <small>↑ ↓ 选择　 Enter 打开　 Esc 关闭</small>
  </Modal>;
}
