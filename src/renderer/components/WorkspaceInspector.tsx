import { memo, useMemo, useState } from 'react';
import { Button, Input } from 'antd';
import { CloseOutlined, CopyOutlined, ExportOutlined, FileOutlined, FileWordOutlined,
  FolderOpenOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import { marked } from 'marked';
import type { ChatMessage } from '../hooks/useChat';
import type { ExecutorTaskView } from '../hooks/useExecutorTaskRecords';
import { collectStructuredFileUrls } from './ChatMessageContent';
import { isDelegatedExecutorToolCall, taskOutput } from '../lib/task-output';
import { TaskTime, formatElapsedTime } from '../hooks/useElapsedSeconds';
import { OutputButton } from './TaskOutput';
import type { Panel } from './ChatHeader';
import { useFileViewer } from './FileViewer';
import { copyText, displayPath, fileKind, localUrl, openLocal, type WorkspaceFile } from '../lib/workspace-files';

interface Props {
  panel: Panel;
  conversationId: string | null;
  messages: ChatMessage[];
  taskViews: Record<string, ExecutorTaskView>;
  onOpen: (id: string) => void;
  onClose: () => void;
}

const indexed = new WeakMap<ChatMessage, WorkspaceFile[]>();
function filesOf(message: ChatMessage) {
  const cached = indexed.get(message);
  if (cached) return cached;
  const items: WorkspaceFile[] = [];
  for (const a of message.attachments ?? []) {
    if (a.storageKey) items.push({ target: a.storageKey, name: a.name, size: a.size, uploaded: true });
  }
  const add = (raw: string) => {
    const target = localUrl(raw);
    if (!target) return;
    const name = displayPath(target).split('/').pop();
    if (name) items.push({ target, name });
  };
  const addLinks = (content?: string) => {
    if (!content?.includes('](')) return;
    try {
      marked.walkTokens(marked.lexer(content), token => {
        if (token.type === 'link' || token.type === 'image') add(token.href);
      });
    } catch { /* 流式 Markdown 可能尚未闭合 */ }
  };
  if (message.role === 'assistant') addLinks(message.content);
  for (const call of message.toolCall ? [message.toolCall] : message.toolCalls ?? []) {
    if (isDelegatedExecutorToolCall(call)) addLinks(taskOutput(call).body);
    if (!call.result || !/file_urls|image_urls|can_openfile_url/.test(call.result)) continue;
    try {
      const links = collectStructuredFileUrls(JSON.parse(call.result));
      [...links.fileUrls, ...links.imageUrls].forEach(add);
    } catch { /* 旧记录可能只有文本 */ }
  }
  if (message.status !== 'loading') indexed.set(message, items);
  return items;
}

const statusLabel = { running: '执行中', completed: '已完成', failed: '失败', aborted: '已停止' };
interface TaskItem {
  id: string;
  title: string;
  status: string;
  available: boolean;
  startedAt?: string;
  finishedAt?: string;
  recordedAt?: string;
  output?: ReturnType<typeof taskOutput>;
}

function tasksOf(messages: ChatMessage[], taskViews: Props['taskViews'], conversationId: string | null) {
  const tasks = new Map<string, TaskItem>();
  for (const msg of messages) {
    for (const call of msg.toolCall ? [msg.toolCall] : msg.toolCalls ?? []) {
      if (!call.callId || !isDelegatedExecutorToolCall(call)) continue;
      const previous = tasks.get(call.callId);
      const output = taskOutput(call);
      const title = output.title || previous?.title || '委派任务';
      const status = msg.status === 'abort' ? '已停止' : output.failed ? '失败' :
        call.status === 'loading' ? '执行中' : !msg.toolCall && !output.raw ? '暂无结果' : '已完成';
      tasks.set(call.callId, { id: call.callId, title, status, available: false,
        output: output.raw ? output : previous?.output, startedAt: output.startedAt ?? previous?.startedAt,
        finishedAt: output.finishedAt, recordedAt: call.createdAt ?? msg.createdAt });
    }
  }
  for (const task of Object.values(taskViews)) {
    if (task.conversationId !== conversationId) continue;
    const id = task.delegateCallId;
    const previous = tasks.get(id);
    tasks.set(id, { ...previous, id, title: task.taskName || previous?.title || '委派任务',
      status: previous?.output?.raw ? previous.status : statusLabel[task.status],
      startedAt: previous?.startedAt ?? task.createdAt, finishedAt: previous?.finishedAt ?? task.finishedAt,
      available: task.hasRecords });
  }
  return [...tasks.values()].reverse().sort((a, b) => Number(b.status === '执行中') - Number(a.status === '执行中'));
}

export const WorkspaceInspector = memo(function WorkspaceInspector(props: Props) {
  const { messages, panel, onClose, onOpen } = props;
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const view = useFileViewer();
  const files = useMemo(() => {
    if (panel !== 'files') return [];
    const targets = new Map<string, WorkspaceFile>();
    for (const msg of messages) for (const f of filesOf(msg)) targets.set(f.target, f);
    return [...targets.values()].reverse();
  }, [messages, panel]);
  const tasks = useMemo(() => panel === 'tasks' ? tasksOf(messages, props.taskViews, props.conversationId) : [], [panel, messages, props.taskViews, props.conversationId]);
  const matches = files.filter(f => (f.name + ' ' + displayPath(f.target)).toLowerCase().includes(query.toLowerCase()));
  const hasMore = (panel === 'files' ? matches.length : tasks.length) > limit;
  return <aside className="workspace-inspector">
    <header>{panel === 'tasks' ? '会话任务' : '会话文件'}
      <Button aria-label="关闭面板" type="text" icon={<CloseOutlined />} onClick={onClose} /></header>
    <div className="inspector-scroll">
      {panel === 'tasks' ? <>
        {!tasks.length && <div className="history-empty">当前对话暂无委派任务</div>}
        {tasks.slice(0, limit).map(t => <div className="task-row" key={t.id}>
          <strong>{t.title}</strong>
          <div><span data-status={t.status}>{t.status}</span>
            {t.output?.seconds !== undefined ? <span>{formatElapsedTime(t.output.seconds)}</span> :
              <TaskTime active={t.status === '执行中'} {...t} />}
            {t.output && <OutputButton output={t.output} title={t.title} />}
            {t.available && <Button type="link" size="small" onClick={() => onOpen(t.id)}>执行记录<RightOutlined /></Button>}
          </div>
        </div>)}
      </> : <>
        <button className="delivery-folder" onClick={() => openLocal('output')}>
          <FolderOpenOutlined /><span>打开交付目录<small>所有对话 · 按年和月归档</small></span><ExportOutlined />
        </button>
        {files.length > 0 && <Input allowClear prefix={<SearchOutlined />} placeholder="按文件名或路径查找"
          value={query} onChange={e => { setQuery(e.target.value); setLimit(50); }} />}
        {!matches.length && <div className="history-empty">{query ? '未找到文件' : '当前对话暂无文件'}</div>}
        {[false, true].map(uploaded => {
          const group = matches.slice(0, limit).filter(f => !!f.uploaded === uploaded);
          if (!group.length) return null;
          return <section key={String(uploaded)}><h3>{uploaded ? '已发送附件' : '回复中的文件'}</h3>
            {group.map(f => <div key={f.target} className="inspector-file">
              <button onClick={() => view(f)} title={displayPath(f.target)}>
                {fileKind(f.name) === 'word' ? <FileWordOutlined /> : <FileOutlined />}
                <span>{f.name}<small dir="auto">{displayPath(f.target)}</small></span>
              </button>
              <Button size="small" type="text" title="复制路径" aria-label="复制路径" icon={<CopyOutlined />}
                onClick={() => copyText(displayPath(f.target))} />
              <Button size="small" type="text" title={uploaded ? '打开附件' : '打开原文件'} aria-label={uploaded ? '打开附件' : '打开原文件'} icon={<ExportOutlined />}
                onClick={() => openLocal(f.target)} />
            </div>)}
          </section>;
        })}
      </>}
      {hasMore && <Button block type="text" onClick={() => setLimit(v => v + 50)}>显示更多</Button>}
    </div>
  </aside>;
});
