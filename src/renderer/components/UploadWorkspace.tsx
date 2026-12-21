import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button, Progress } from 'antd';
import {
  CheckCircleOutlined, ClearOutlined, CloseOutlined, CloudUploadOutlined, ExclamationCircleOutlined,
  FileOutlined, MinusOutlined, ReloadOutlined, StopOutlined, UpOutlined,
} from '@ant-design/icons';
import { finished, projectUploads as queue, type UploadItem } from '../lib/project-uploads';
import { DockTitle, usePaneSide, WorkspaceStatus } from './DockLayout';
import { PaneDivider } from './PaneDivider';
import { PanelWindow, WindowButton } from './PanelWindow';
import '../styles/project-uploads.css';

function bytes(n: number) {
  const i = Math.min(4, Math.max(0, Math.floor(Math.log2(n || 1) / 10)));
  return Number((n / 1024 ** i).toFixed(i ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}

function duration(seconds: number) {
  if (seconds < 60) return Math.ceil(seconds) + ' 秒';
  if (seconds < 3600) return Math.ceil(seconds / 60) + ' 分钟';
  return Math.ceil(seconds / 360) / 10 + ' 小时';
}

const labels = {
  waiting: '等待上传', sending: '上传中', cancelling: '正在取消', cancelled: '已取消',
  conflict: '有同名文件', skipped: '已跳过', done: '已上传', failed: '上传失败',
};
const UploadRow = memo(function UploadRow({ item }: { item: UploadItem }) {
  const { state, name, target, relative, size, sent, speed } = item;
  const path = (target.directory || '~').replace(/\/$/, '') + '/' + relative;
  const destination = item.projectName + ' · ' + path;
  const percent = size ? Math.min(99, Math.floor(sent * 100 / size)) : 0;
  const saving = sent === size && size > 0;
  const active = state === 'sending';
  const conflict = state === 'conflict';
  return <li className="upload-row" data-state={state}>
    <div className="upload-file">
      {state === 'done' ? <CheckCircleOutlined /> : conflict || state === 'failed' ? <ExclamationCircleOutlined /> : <FileOutlined />}
      <span title={item.path}>{name}</span>
      <small title={target.username + '@' + target.host + ' · ' + path}>{destination}</small>
    </div>
    <div className="upload-detail">
      {active ? <>
        <div className="upload-metrics">
          <span>{bytes(sent)} / {bytes(size)}</span>
          {!saving && speed > 0 && <span>{bytes(speed)}/s · 约剩 {duration((size - sent) / speed)}</span>}
        </div>
        <Progress size="small" percent={saving ? 100 : percent} showInfo={false} status="active" />
      </> : <span title={item.error}>{item.error || bytes(size)}</span>}
    </div>
    <span className="upload-state">{active ? (saving ? '正在保存' : sent ? percent + '%' : '正在连接') : labels[state]}</span>
    <div className="upload-actions">
      {conflict ? <>
        <Button type="link" size="small" title="保留两份" onClick={() => queue.retry(item)}>保留两份</Button>
        <Button type="text" size="small" title="跳过" onClick={() => queue.skip(item.id)}>跳过</Button>
      </> : active || state === 'waiting' || state === 'cancelling'
        ? <Button type="text" size="small" aria-label="取消上传" title="取消上传" loading={state === 'cancelling'}
          icon={<StopOutlined />} onClick={() => void queue.cancel(item)} />
        : <>
          {(state === 'failed' || state === 'cancelled') &&
            <Button type="text" size="small" title="重试" aria-label="重试" icon={<ReloadOutlined />} onClick={() => queue.retry(item)} />}
          <Button type="text" size="small" title="移除记录" aria-label="移除记录" icon={<CloseOutlined />} onClick={() => queue.remove(item.id)} />
        </>}
    </div>
  </li>;
});

function UploadList() {
  const items = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const pending = items.filter(item => !finished(item));
  return <div className="upload-body">
    {!items.length ? <div className="uploads-empty"><CloudUploadOutlined />暂无上传记录</div> :
      <ul>{[...pending, ...items.filter(finished)].map(item => <UploadRow key={item.id} item={item} />)}</ul>}
  </div>;
}

function summary(collapsed: boolean) {
  const rows = queue.snapshot();
  if (!rows.length) return '';
  const sending = rows.find(item => item.state === 'sending');
  const issues = rows.filter(item => item.state === 'failed' || item.state === 'conflict').length;
  const done = rows.filter(item => item.state === 'done').length;
  const count = '已上传 ' + done + '/' + rows.length;
  const status = [count];
  if (collapsed && sending?.size) status.push('当前文件 ' + Math.min(99, Math.floor(100 * sending.sent / sending.size)) + '%');
  if (issues) status.push(issues + ' 项待处理');
  return status.join(' · ');
}

function UploadSummary({ collapsed }: { collapsed: boolean }) {
  const text = useSyncExternalStore(queue.subscribe, () => summary(collapsed));
  return <span className="upload-summary">{text}</span>;
}

function BackgroundUploads() {
  const busy = useSyncExternalStore(queue.subscribe, () => queue.snapshot().some(item => !finished(item)));
  if (!busy) return null;
  return <WorkspaceStatus><button className="background-uploads" title="查看上传队列" onClick={queue.show}>
    <CloudUploadOutlined />上传队列<UploadSummary collapsed />
  </button></WorkspaceStatus>;
}

function ClearButton() {
  const canClear = useSyncExternalStore(queue.subscribe, () => queue.snapshot().some(finished));
  return <Button type="text" size="small" title="清除已结束的记录" aria-label="清除已结束的记录" disabled={!canClear}
    onClick={queue.clear} icon={<ClearOutlined />} />;
}

export function UploadWorkspace({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [collapsed, collapse] = useState(false);
  const [popup, detach] = useState<Window>();
  const layout = useRef<HTMLDivElement>(null);
  const preferred = usePaneSide('uploads');
  const [narrow, setNarrow] = useState(false);
  const sideways = preferred === 'left' || preferred === 'right';
  useLayoutEffect(() => {
    if (!open || !sideways) return;
    const node = layout.current!;
    const measure = () => setNarrow(node.clientWidth < 820);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, sideways]);
  useEffect(() => queue.onOpen(() => {
    setOpen(true);
    collapse(false);
    popup?.focus();
  }), [popup]);
  const side = collapsed || (sideways && narrow) ? 'bottom' : preferred;
  const toggle = collapsed ? '展开上传队列' : '收起上传队列';
  const close = () => { detach(undefined); setOpen(false); };
  return <div className="upload-layout" ref={layout} data-uploads={side}>
    {children}
    {!open && <BackgroundUploads />}
    {open && !popup && !collapsed && <PaneDivider pane="uploads" side={side} />}
    {open && <PanelWindow popup={popup} onWindowClose={close}>
      <aside className="project-uploads" aria-label="上传队列" data-collapsed={collapsed}>
        <DockTitle pane="uploads" className="upload-heading" disabled={!!popup}>
          <strong>上传队列</strong><UploadSummary collapsed={collapsed} />
          <ClearButton />
          {!popup && <Button type="text" className="upload-toggle" size="small" title={toggle} aria-label={toggle}
            onClick={() => collapse(!collapsed)} icon={collapsed ? <UpOutlined /> : <MinusOutlined />} />}
          <WindowButton popup={popup} label="上传队列" move={next => { collapse(false); detach(next); }} />
          {!popup && <Button type="text" size="small" title="关闭面板，上传继续" aria-label="关闭上传队列"
            onClick={close} icon={<CloseOutlined />} />}
        </DockTitle>
        {!collapsed && <UploadList />}
      </aside>
    </PanelWindow>}
  </div>;
}
