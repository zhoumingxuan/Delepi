import { memo, useMemo, useState } from 'react';
import { Button } from 'antd';
import { CloseOutlined, RightOutlined } from '@ant-design/icons';
import type { ChatMessage } from '../hooks/useChat';
import type { ExecutorTaskView } from '../hooks/useExecutorTaskRecords';
import { isDelegatedExecutorToolCall, taskOutput } from '../lib/task-output';
import { TaskTime, formatElapsedTime } from '../hooks/useElapsedSeconds';
import { OutputButton } from './TaskOutput';
import { DockTitle } from './DockLayout';
interface Props {
  conversationId: string | null;
  messages: ChatMessage[];
  taskViews: Record<string, ExecutorTaskView>;
  onOpen: (id: string) => void;
  onClose: () => void;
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
  const { messages, onClose, onOpen, taskViews, conversationId } = props;
  const [limit, setLimit] = useState(50);
  const tasks = useMemo(() => tasksOf(messages, taskViews, conversationId), [messages, taskViews, conversationId]);
  return <aside className="workspace-inspector">
    <DockTitle pane="inspector" className="task-heading">会话任务
      <Button aria-label="关闭面板" type="text" icon={<CloseOutlined />} onClick={onClose} /></DockTitle>
    <div className="inspector-scroll">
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
      {tasks.length > limit && <Button block type="text" onClick={() => setLimit(v => v + 50)}>显示更多</Button>}
    </div>
  </aside>;
});
