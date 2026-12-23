import { memo } from 'react';
import { Button, Collapse } from 'antd';
import { CheckCircleOutlined, ClockCircleOutlined, CloseCircleOutlined, LoadingOutlined, StopOutlined } from '@ant-design/icons';
import { TaskTime, formatElapsedTime } from '../hooks/useElapsedSeconds';
import { delegateTaskOutput, type DelegateItem } from '../lib/delegate-timeline';
import type { ExecutorTaskChatMessage } from '../lib/executor-record-messages';
import { OutputButton } from './TaskOutput';

interface Props {
  items: DelegateItem[];
  executorPanel?: { onOpenPanel: (id: string) => void; activeDelegateCallId: string | null };
}

const states = {
  running: { icon: <LoadingOutlined />, text: '执行中' },
  completed: { icon: <CheckCircleOutlined />, text: '已完成' },
  failed: { icon: <CloseCircleOutlined />, text: '失败' },
  aborted: { icon: <StopOutlined />, text: '已取消' },
  pending: { icon: <ClockCircleOutlined />, text: '等待中' },
};

function taskState(item: DelegateItem) {
  const { call, message, hasRecords } = item;
  const badge = (message as ExecutorTaskChatMessage | undefined)?.executorTask;
  const output = delegateTaskOutput(item);
  const status = message?.status === 'abort' || output.aborted || badge?.status === 'aborted' ? 'aborted'
    : output.failed ? 'failed' : output.raw ? 'completed' : badge?.status ?? (message ? 'running' : 'pending');
  return { id: call.callId, badge, output, status, hasRecords, title: badge?.taskName || output.title || '委派任务' } as const;
}

export const DelegateBatch = memo(function DelegateBatch({ items, executorPanel }: Props) {
  const tasks = items.map(taskState);
  const title = tasks[0].output.group || '任务组';
  const counts = { completed: 0, running: 0, pending: 0, failed: 0, aborted: 0 };
  for (const task of tasks) counts[task.status]++;
  return <Collapse ghost className="delegate-batch" defaultActiveKey="tasks" expandIconPlacement="end"
    styles={{ header: { padding: '0.25em 0' }, title: { minWidth: 0 }, body: { padding: 0 } }}
    items={[{
      key: 'tasks',
      label: <div className="delegate-heading">
        <strong title={title}>{title}</strong>
        <span className="delegate-counts" aria-live="polite">
          <span>已完成 {counts.completed}/{tasks.length}</span>
          {counts.running > 0 && <span>{counts.running} 项执行中</span>}
          {counts.failed > 0 && <span data-state="failed">{counts.failed} 项失败</span>}
          {counts.aborted > 0 && <span>{counts.aborted} 项已取消</span>}
        </span>
      </div>,
      children: <ul className="delegate-list">
        {tasks.map(({ id, badge, output, title, status, hasRecords }) => {
          const running = status === 'running';
          return <li key={id} data-state={status}>
            <span className="delegate-icon" title={states[status].text}>{states[status].icon}</span>
            <div className="delegate-work">
              <span className="delegate-name" title={title}>{title}</span>
              <div className="delegate-detail">
                {output.member && <span title={output.member}>{output.member}</span>}
                <span className="delegate-state">{states[status].text}</span>
                {running && badge?.latestThinkingLine && <span title={badge.latestThinkingLine}>{badge.latestThinkingLine}</span>}
              </div>
            </div>
            <div className="delegate-actions">
              {output.seconds !== undefined && !running
                ? <span className="task-time" title={output.startedAt}>{formatElapsedTime(output.seconds)}</span>
                : <TaskTime active={running} startedAt={badge?.startedAt ?? output.startedAt}
                  finishedAt={badge?.finishedAt ?? output.finishedAt} />}
              {hasRecords && executorPanel && <Button type="link" size="small"
                aria-pressed={executorPanel.activeDelegateCallId === id}
                onClick={() => executorPanel.onOpenPanel(id)}>执行记录</Button>}
              {output.raw && <OutputButton title={title} output={output} />}
            </div>
          </li>;
        })}
      </ul>,
    }]} />;
}, (a, b) => a.executorPanel === b.executorPanel && a.items.length === b.items.length &&
  a.items.every(({ message, call, hasRecords }, i) => b.items[i].message === message &&
    b.items[i].call === call && b.items[i].hasRecords === hasRecords));
