import { memo, useState, useSyncExternalStore } from 'react';
import type { AssistantSession } from '../lib/smart-edit-origin';
import { ViewMenu } from './WorkspaceViews';
import { SmartEditIcon } from './SmartEditIcon';
import { ResumeEditor } from './EditorWorkspace';
import { Badge, Button, Empty, Input, Modal } from 'antd';
import {
  ApartmentOutlined, CodeOutlined, LoadingOutlined, DownOutlined, MenuFoldOutlined,
  MenuUnfoldOutlined, PlusOutlined, SearchOutlined, SettingOutlined,
} from '@ant-design/icons';
import type { SidebarConversation } from './Sidebar';

export type Panel = 'tasks' | 'assistant';

interface HeaderProps {
  title: string;
  project: string;
  onProject: () => void;
  onFindFiles: () => void;
  canFindFiles: boolean;
  onOpenTerminal?: () => void;
  model: string;
  runState: '执行中' | '正在回复' | '等待确认' | null;
  onQuestion: () => void;
  collapsed: boolean;
  panel: Panel | null;
  assistant: AssistantSession;
  onMenuClick: () => void;
  onSettingsClick: () => void;
  onSearch: () => void;
  onNewChat: () => void;
  onPanel: (panel: Panel) => void;
}

function AssistantButton({ assistant, panel, onPanel }: Pick<HeaderProps, 'assistant' | 'panel' | 'onPanel'>) {
  const status = useSyncExternalStore(assistant.subscribe, assistant.status);
  const waiting = status === 'waiting';
  const busy = status === 'busy' || status === 'computer';
  return <Button type="text" aria-pressed={panel === 'assistant'} aria-label="智能助手"
    title={waiting ? '智能助手 · 等待确认' : busy ? '智能助手 · 处理中' : '智能助手'}
    icon={busy ? <LoadingOutlined /> : <Badge dot={waiting} color="orange"><SmartEditIcon /></Badge>}
    onClick={() => onPanel('assistant')}><span className="assistant-label">智能助手</span></Button>;
}

export const ChatHeader = memo(function ChatHeader(props: HeaderProps) {
  const { collapsed, project, title, model, panel, onPanel } = props;
  const toggle = collapsed ? '展开侧栏' : '收起侧栏';
  return <header className="workspace-header">
    <Button type="text" icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
      aria-label={toggle} title={toggle + ' (Ctrl+B)'} onClick={props.onMenuClick} />
    {collapsed && <>
      <Button type="text" icon={<PlusOutlined />} title="新建对话" aria-label="新建对话" onClick={props.onNewChat} />
      <Button type="text" icon={<SearchOutlined />} title="查找对话" aria-label="查找对话" onClick={props.onSearch} />
    </>}
    <div className="workspace-title" title={[project, title].filter(Boolean).join(' / ')}>
      {project && <><button className="project-link" title={'查看项目文件 · ' + project}
        onClick={props.onProject}>{project}</button><span> / </span></>}{title}
    </div>
    {props.runState === '等待确认' ?
      <Button className="run-state waiting" type="text" size="small" title="查看待确认的问题" onClick={props.onQuestion}>
        <i className="state-dot" />{props.runState}
      </Button> :
      props.runState && <span className="run-state" role="status"><i className="state-dot active" />{props.runState}</span>}
    {model && <Button className="model-switch" type="text" title={'模型方案 · ' + model}
      onClick={props.onSettingsClick}><span>{model}</span><DownOutlined /></Button>}
    <div className="panel-actions">
      <ResumeEditor />
      <ViewMenu onSearch={props.onFindFiles} canSearch={props.canFindFiles} onModel={props.onSettingsClick}
        sidebar={{ label: '侧栏', visible: !collapsed, toggle: props.onMenuClick }}
        tasks={{ label: '会话任务', visible: panel === 'tasks', toggle: () => onPanel('tasks') }}
        assistant={{ label: '智能助手', visible: panel === 'assistant', toggle: () => onPanel('assistant') }} />
      {props.onOpenTerminal && <Button type="text" title="打开终端窗口" aria-label="打开终端窗口"
        icon={<CodeOutlined />} onClick={props.onOpenTerminal}><span className="terminal-label">终端</span></Button>}
      <AssistantButton assistant={props.assistant} panel={panel} onPanel={onPanel} />
      <Button type="text" aria-label="任务" title="会话任务" aria-pressed={panel === 'tasks'} icon={<ApartmentOutlined />}
        onClick={() => onPanel('tasks')}><span className="task-label">任务</span></Button>
      {collapsed && <Button type="text" icon={<SettingOutlined />} aria-label="设置" title="设置" onClick={props.onSettingsClick} />}
    </div>
  </header>;
});

interface QuickProps {
  conversations: SidebarConversation[];
  commands: { label: string; run: () => void }[];
  onSelect: (id: string) => void;
  onClose: () => void;
}

export function QuickOpen({ conversations, commands, onSelect, onClose }: QuickProps) {
  const [text, setText] = useState('');
  const [index, setIndex] = useState(0);
  const query = text.trim().toLocaleLowerCase();
  const options = commands.filter(c => c.label.toLocaleLowerCase().includes(query))
    .map(c => ({ ...c, id: c.label, info: '操作' }));
  for (const item of conversations) {
    if (options.length >= 40) break;
    const label = item.title?.trim() || '未命名对话';
    const info = [item.projectName, (item.updatedAt || item.createdAt)?.slice(0, 10)]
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
      aria-label="查找对话或操作" placeholder="按标题、项目名查找对话，或输入操作名称" onChange={e => { setText(e.target.value); setIndex(0); }}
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
      {options.length ? options.map((item, i) => <Button block key={item.id} id={'quick-' + i}
        color={i === index ? 'primary' : 'default'} variant={i === index ? 'filled' : 'text'}
        aria-current={i === index} onClick={() => select(i)}>
        <span>{item.label}</span><small>{item.info}</small>
      </Button>) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到匹配项" />}
    </div>
    <small>↑ ↓ 选择　 Enter 打开　 Esc 关闭</small>
  </Modal>;
}
