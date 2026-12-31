import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Alert, App, Badge, Button, Checkbox, ConfigProvider, Empty, Flex, Listy, Modal, Progress, Spin, Tooltip, Typography, theme, type ListyRef } from 'antd';
import {
  ClearOutlined, CloseCircleOutlined, CloudDownloadOutlined, CloudUploadOutlined, DeleteOutlined,
  FolderOpenOutlined, MinusOutlined, ReloadOutlined, StopOutlined, SwapOutlined, UpOutlined,
} from '@ant-design/icons';
import type { UploadHistoryEntry } from '@shared/project-files';
import { pending, projectUploads as queue, uploadDirectory, type UploadItem } from '../lib/project-uploads';
import { DockClose, DockTitle, usePaneSide, WorkspaceStatus } from './DockLayout';
import { PaneDivider } from './PaneDivider';
import { useAppearance } from './Appearance';
import { ViewSection, showPanel } from './WorkspaceViews';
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

type Row = UploadItem | UploadHistoryEntry;
const { Text } = Typography;
const direction = (item: Row) => item.direction === 'download' ? '下载' : '上传';

function useRevealDownload() {
  const { message } = App.useApp();
  return useCallback(async (id: string) => {
    try {
      const result = await window.electronAPI.projectFiles.revealDownload(id);
      if (result?.error) message.warning(result.error);
    } catch { message.error('无法打开下载位置'); }
  }, [message]);
}

function UploadConfirmation() {
  const request = useSyncExternalStore(queue.subscribe, queue.confirmation);
  const [all, setAll] = useState(false);
  if (!request) return null;
  const { file, existing, occupied, remaining, answer } = request;
  function choose(action: 'overwrite' | 'keepBoth' | 'cancel') {
    answer(action, all);
    setAll(false);
  }
  return <Modal open centered title="文件同名" onCancel={() => choose('cancel')}
    footer={<Flex justify="end" gap="small" wrap>
      <Button aria-label="取消" onClick={() => choose('cancel')}>取消</Button>
      {existing && <Button danger aria-label="覆盖" onClick={() => choose('overwrite')}>覆盖</Button>}
      <Button type="primary" onClick={() => choose('keepBoth')}>保留两份</Button>
    </Flex>}>
    <Flex vertical gap="small" className="upload-confirm">
      <Text strong title={file.path}>{file.name}</Text>
      <Text type="secondary">{file.projectName} · {uploadDirectory(file)}</Text>
      {existing ? <Text>远端 {bytes(existing.size)} · 本机 {bytes(file.size)}</Text> :
        <Text>{occupied ? '已选择同名文件，将自动重命名。' : '远端同名项无法覆盖，将自动重命名。'}</Text>}
      {remaining > 0 && <Checkbox checked={all} onChange={event => setAll(event.target.checked)}>
        对其余 {remaining} 个同类文件执行相同操作
      </Checkbox>}
    </Flex>
  </Modal>;
}

function UploadStatus({ item }: { item: Row }) {
  const { state, size, error } = item;
  const action = direction(item);
  if (state === 'sending') {
    const { sent, speed } = item;
    const saving = sent === size && (size > 0 || item.sizeKnown);
    const percent = saving ? 100 : size ? Math.min(99, Math.floor(sent * 100 / size)) : 0;
    const remaining = speed > 0 && sent < size ? '约剩 ' + duration((size - sent) / speed) : '';
    return <>
      <Flex className="upload-transfer" align="center" gap="small">
        <Text className="upload-state">{saving ? '正在保存' : item.sizeKnown || sent ? <><span>{action}中 </span>{percent}%</> : '正在连接'}</Text>
        <Progress className="upload-bar" size="small" percent={percent} status="active" showInfo={false} aria-label={action + '进度'} />
      </Flex>
      {remaining && <Text type="secondary" className="upload-detail" title={remaining + ' · ' + bytes(speed) + '/s'}>
        <span className="transfer-eta">{remaining} · </span><span className="upload-speed">{bytes(speed)}/s</span>
      </Text>}
    </>;
  }
  const labels = { waiting: '等待' + action, cancelling: '正在取消', cancelled: '已取消',
    skipped: '已跳过', done: '已' + action, failed: action + '失败' };
  const status = state === 'done' ? 'success' : state === 'failed' ? 'error' : 'default';
  return <>
    <Badge className="upload-result" status={status} text={
      <Text type={state === 'failed' ? 'danger' : status === 'default' ? 'secondary' : undefined}>{labels[state]}</Text>
    } />
    {error && <Text className="upload-detail" type="secondary" ellipsis={{ tooltip: error }}>{error}</Text>}
  </>;
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const shortTimeFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const fullTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'long' });
function UploadTime({ value }: { value: number }) {
  return <time dateTime={new Date(value).toISOString()} title={fullTimeFormat.format(value)}>
    <span>{timeFormat.format(value)}</span><span>{shortTimeFormat.format(value)}</span>
  </time>;
}

const UploadRow = memo(function UploadRow({ item, live }: { item: Row; live?: UploadItem }) {
  const { message } = App.useApp();
  const reveal = useRevealDownload();
  const { state, name, size } = item;
  const extension = name.lastIndexOf('.');
  const downloading = item.direction === 'download';
  const action = direction(item);
  const remote = item.projectName + ' · ' + ('target' in item ? uploadDirectory(item) : item.directory);
  const remoteFile = remote.replace(/\/$/, '') + '/' + (item.sourceName || name);
  const location = downloading ? item.path.slice(0, -name.length) : remote;
  const details = <div className="transfer-paths">
    <span>来源</span><bdi>{downloading ? remoteFile : item.path}</bdi>
    <span>目标</span><bdi>{downloading ? item.path : remoteFile}</bdi>
  </div>;
  return <div className="upload-row" data-state={state} data-direction={downloading ? 'download' : 'upload'}>
    <div className="upload-file">
      {downloading ? <CloudDownloadOutlined title="下载" aria-label="下载" /> : <CloudUploadOutlined title="上传" aria-label="上传" />}
      <Tooltip title={details} placement="topLeft" styles={{ root: { maxWidth: 'min(32rem, 90vw)' } }}>
        <Text className="upload-name" type={state === 'cancelled' || state === 'skipped' ? 'secondary' : undefined}>
          <span>{extension > 0 ? name.slice(0, extension) : name}</span>
          {extension > 0 && <span>{name.slice(extension)}</span>}
        </Text>
      </Tooltip>
      <Flex align="center" className="upload-size">
        {item.finishedAt !== undefined && <UploadTime value={item.finishedAt} />}
        {item.sizeKnown !== false && <Text type="secondary">
          {state === 'sending' || state === 'cancelling' ? bytes(item.sent) + ' / ' : ''}{bytes(size)}
        </Text>}
        <span className="transfer-location" title={location}>{action}到 {location}</span>
      </Flex>
    </div>
    <UploadStatus item={item} />
    <div className="upload-actions">
      {state === 'sending' || state === 'waiting' || state === 'cancelling'
        ? <Button type="text" danger={state === 'sending'} icon={<StopOutlined />} loading={state === 'cancelling'}
          aria-label={'取消' + action} title={'取消' + action} onClick={() => void queue.cancel(item).catch(error => message.error(error.message))} />
        : <>
          {downloading && state === 'done' &&
            <Button type="text" title="在文件夹中显示" aria-label="在文件夹中显示" icon={<FolderOpenOutlined />} onClick={() => void reveal(item.id)} />}
          {live &&
            <Button color="primary" variant="text" title={'重新' + action} aria-label={'重新' + action} icon={<ReloadOutlined />} onClick={() => void queue.retry(live).catch(error => message.error(error.message))} />}
          <Tooltip title="删除记录" placement="bottom">
            <Button className="upload-delete" type="text" aria-label="删除记录" icon={<DeleteOutlined />} onClick={() => queue.remove(item.id)} />
          </Tooltip>
        </>}
    </div>
  </div>;
});

function UploadRows({ rows, live }: { rows: Row[]; live: Map<string, UploadItem> }) {
  const { token } = theme.useToken();
  const listRef = useRef<ListyRef>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const virtual = rows.length > 50;
  // 发起传输时回到队首，后续进度更新保留用户的滚动位置。
  useEffect(() => queue.onOpen(visible => {
    if (visible) listRef.current?.scrollTo(0);
  }), []);
  useLayoutEffect(() => {
    if (!virtual) return;
    const node = viewport.current!;
    const measure = () => setHeight(node.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [virtual]);
  const list = <Listy ref={listRef} className="upload-body" rowKey="id" items={rows} virtual={virtual} height={virtual ? height : undefined}
    itemRender={item => <UploadRow item={item} live={live.get(item.id)} />} />;
  if (!virtual) return list;
  // Listy 用 fontHeight 加上下内边距估算未渲染项。按两行图标按钮和分隔线计算，避免到达末尾时回跳。
  const listTokens = { fontHeight: token.controlHeightSM * 2 + token.lineWidth, itemPaddingBlock: token.paddingSM };
  return <div ref={viewport} className="upload-viewport">
    {height > 0 && <ConfigProvider theme={{ components: { Listy: listTokens } }}>{list}</ConfigProvider>}
  </div>;
}

function UploadList() {
  const items = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const records = useSyncExternalStore(queue.subscribe, queue.history);
  const problem = useSyncExternalStore(queue.subscribe, queue.historyError);
  const active: UploadItem[] = [];
  const live = new Map<string, UploadItem>();
  for (const item of items) {
    if (item.state === 'sending' || item.state === 'cancelling') active.unshift(item);
    else if (pending(item)) active.push(item);
    else if (item.state === 'failed' || item.state === 'cancelled') live.set(item.id, item);
  }
  if (!records && !active.length) return <Spin className="uploads-empty" size="small" />;
  const rows = [...active, ...(records ?? [])];
  return <>
    {problem && <Alert type="error" showIcon title={problem} />}
    {rows.length ? <UploadRows rows={rows} live={live} /> :
      <Empty className="uploads-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无传输记录" />}
  </>;
}

function summary(collapsed: boolean) {
  const rows = queue.snapshot();
  const current = rows.find(item => item.state === 'sending' || item.state === 'cancelling');
  const waiting = rows.filter(item => item.state === 'waiting').length;
  const status: string[] = [];
  if (current?.state === 'cancelling') status.push('正在取消');
  else if (current) {
    if (current.sent === current.size && (current.size || current.sizeKnown)) status.push('正在保存');
    else if (collapsed && current.size) status.push(direction(current) + '中 ' + Math.floor(100 * current.sent / current.size) + '%');
    else status.push(direction(current) + '中');
  }
  if (waiting) status.push(waiting + ' 项等待');
  return status.join(' · ');
}

function UploadSummary({ collapsed }: { collapsed: boolean }) {
  const text = useSyncExternalStore(queue.subscribe, () => summary(collapsed));
  return <span className="upload-summary" title={text}>{text}</span>;
}

function BackgroundUploads() {
  const busy = useSyncExternalStore(queue.subscribe, queue.busy);
  const failures = useSyncExternalStore(queue.subscribe, () => {
    if (queue.busy()) return '';
    const failed = queue.snapshot().filter(item => item.state === 'failed');
    if (!failed.length) return '';
    const action = failed.every(item => direction(item) === direction(failed[0])) ? direction(failed[0]) : '传输';
    return failed.length + ' 项' + action + '失败';
  });
  if (!busy && !failures) return null;
  return <WorkspaceStatus>
    <Button className="background-uploads" size="small" type="text" danger={!busy}
      icon={busy ? <SwapOutlined /> : <CloseCircleOutlined />}
      title={busy ? '查看传输队列' : '查看传输失败原因'} onClick={queue.show}>
      {busy ? <UploadSummary collapsed /> : <>{failures} · <span>查看队列</span></>}
    </Button>
  </WorkspaceStatus>;
}

function ClearButton() {
  const canClear = useSyncExternalStore(queue.subscribe, () => !!queue.history()?.length);
  return <Button type="text" size="small" title="清除已结束的记录" aria-label="清除已结束的记录"
    disabled={!canClear} onClick={queue.clear} icon={<ClearOutlined />} />;
}

export function UploadWorkspace({ children }: { children: ReactNode }) {
  const { message } = App.useApp();
  const reveal = useRevealDownload();
  const dark = useAppearance().theme === 'dark';
  const [open, setOpen] = useState(false);
  const busy = useSyncExternalStore(queue.subscribe, queue.busy);
  const [collapsed, collapse] = useState(false);
  const [popup, detach] = useState<Window>();
  const layout = useRef<HTMLDivElement>(null);
  const preferred = usePaneSide('uploads');
  const [narrow, setNarrow] = useState(false);
  const sideways = preferred === 'left' || preferred === 'right';
  useEffect(() => queue.onDownloaded(({ id, name }) => {
    void message.success({
      key: 'project-download', duration: 4,
      content: <span className="download-complete">
        已下载<span title={name}>{name}</span>
        <Button type="link" size="small" onClick={() => void reveal(id)}>在文件夹中显示</Button>
      </span>,
    });
  }), [message, reveal]);
  useLayoutEffect(() => {
    if (!open || !sideways) return;
    const node = layout.current!;
    const measure = () => setNarrow(node.clientWidth < 820);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, sideways]);
  useEffect(() => queue.onOpen(visible => {
    setOpen(visible);
    collapse(false);
    if (visible) {
      message.destroy('project-download');
      if (popup) showPanel(popup);
    } else detach(undefined);
  }), [message, popup]);
  const side = collapsed || (sideways && narrow) ? 'bottom' : preferred;
  const toggle = collapsed ? '展开传输队列' : '收起传输队列';
  const close = () => { detach(undefined); setOpen(false); };
  return <div className="upload-layout" ref={layout} data-uploads={side}>
    <ViewSection label="传输队列" visible={open && !popup && !collapsed}
      toggle={popup ? undefined : open && !collapsed ? close : queue.show}
      windows={popup ? [{ popup, label: '传输队列', dock: () => { collapse(false); detach(undefined); } }] : []}>
      {children}
    </ViewSection>
    <UploadConfirmation />
    {!open && <BackgroundUploads />}
    {open && <PanelWindow popup={popup} onWindowClose={close}>
      {!popup && !collapsed && <PaneDivider pane="uploads" side={side} />}
      <aside className="project-uploads" aria-label="传输队列" data-collapsed={collapsed}>
        <DockTitle pane="uploads" className="upload-heading" disabled={!!popup}>
          <strong>传输队列</strong>
          {!popup && <DockClose label="关闭传输队列" title={busy ? '关闭面板，传输继续' : undefined} onClose={close} />}
          <UploadSummary collapsed={collapsed} />
          <ClearButton />
          {!popup && <Button type="text" className="upload-toggle" size="small" title={toggle} aria-label={toggle}
            onClick={() => collapse(!collapsed)} icon={collapsed ? <UpOutlined /> : <MinusOutlined />} />}
          <WindowButton popup={popup} label="传输队列" move={next => { collapse(false); detach(next); }} />
        </DockTitle>
        {!collapsed && <ConfigProvider componentSize="small" theme={{ algorithm: dark ? [theme.darkAlgorithm, theme.compactAlgorithm] : theme.compactAlgorithm }}>
          <UploadList />
        </ConfigProvider>}
      </aside>
    </PanelWindow>}
  </div>;
}
