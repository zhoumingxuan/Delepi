import { useState } from 'react';
import { Alert, Button, Modal } from 'antd';
import { DatabaseOutlined, ClockCircleOutlined, CopyOutlined } from '@ant-design/icons';
import { TaskTime, formatElapsedTime } from '../hooks/useElapsedSeconds';
import { memorySummary, taskOutput } from '../lib/task-output';
import { resolveToolDisplayName } from '../lib/tool-display-names';
import { copyText } from '../lib/workspace-files';
import { FilePreviewOrigin } from './FileViewer';
import { RichMarkdown } from './RichMarkdown';
import type { ToolCallInfo } from './ToolCallCard';

export function MemoryAction({ call }: { call: ToolCallInfo }) {
  const [open, setOpen] = useState(false);
  const info = memorySummary(call);
  const status = call.status === 'loading' ? '进行中' : info.error ? '失败' :
    info.count === null ? '已完成' : info.count + ' 条';
  return <div className="memory-action">
    <button aria-expanded={open} disabled={!call.result} onClick={() => setOpen(v => !v)}>
      <DatabaseOutlined />{resolveToolDisplayName(call.name)}
      <span data-error={info.error}>{status}</span>
      {info.missing > 0 && <span>未命中 {info.missing} 条</span>}
      {call.result && <small>{open ? '收起' : '详情'}</small>}
    </button>
    {open && <div className="result-info">
      {info.entries.map((m, i) => <div key={i}>
        <strong>#{m.id} {m.title}</strong> {m.deleted === false && '未删除'}
        {m.text && <p>{m.text}</p>}
      </div>)}
      <details open={info.error || !info.entries.length}><summary>原始结果</summary><pre>{call.result}</pre></details>
    </div>}
  </div>;
}

export function OutputButton({ output, title }: { output: ReturnType<typeof taskOutput>; title: string }) {
  const [open, setOpen] = useState(false);
  if (!output.raw.trim()) return null;
  return <>
    <Button size="small" type="link" onClick={() => setOpen(true)}>查看输出</Button>
    {open && <Modal title={title} open width="min(840px,90vw)" centered onCancel={() => setOpen(false)}
      footer={<Button icon={<CopyOutlined />} onClick={() => copyText(output.body || output.raw)}>复制输出</Button>}>
      <div className="result-info">
        {output.failed && !output.aborted && <Alert type="error" title="任务执行失败" />}
        {output.warnings && <Alert type="warning" title={output.warnings} />}
        {output.body && <FilePreviewOrigin onLeave={() => setOpen(false)}>
          <RichMarkdown content={output.body} />
        </FilePreviewOrigin>}
        {output.body !== output.raw && <details open={!output.body}><summary>原始结果</summary><pre>{output.raw}</pre></details>}
      </div>
    </Modal>}
  </>;
}

export function DelegatedResult({ call, recordedAt, aborted }: {
  call: ToolCallInfo; recordedAt: string; aborted: boolean;
}) {
  const output = taskOutput(call);
  const title = output.title || '委派任务';
  const active = call.status === 'loading' && !aborted;
  const status = aborted || output.aborted ? '已取消' : active ? '执行中' : output.failed ? '失败' : '已完成';
  return <div className="delegated-result">
    <strong>{title}</strong>
    <div className="result-meta">
      {output.member && <span>{output.member}</span>}
      <span data-status={status}>{status}</span>
      {output.seconds !== undefined && !active ?
        <span className="task-time" title={output.startedAt}><ClockCircleOutlined /> {formatElapsedTime(output.seconds)}</span> :
        <TaskTime {...output} active={active} recordedAt={recordedAt} />}
      <OutputButton title={title} output={output} />
      {!active && !output.raw && <span>无输出</span>}
    </div>
  </div>;
}
