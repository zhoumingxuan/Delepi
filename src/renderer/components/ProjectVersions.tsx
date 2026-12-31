import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Checkbox, Drawer, Input, Modal, Segmented, Select, Spin } from 'antd';
import { BranchesOutlined, CompressOutlined, ExpandOutlined, FileOutlined, ReloadOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import type { ChangeList, FileError, GitState, VersionRequest, VersionSource, VersionView } from '@shared/project-files';
import { confirmGitInit, GitTimeline } from './GitTimeline';
import { GitPanel } from './GitPanel';
import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import { projectLocation, relativeTo, type FileLocation } from '@shared/project-location';
import { targetKey, type ExecutionTarget } from '@shared/project-ssh';
import { usePaneSide } from './DockLayout';
import { DiffView } from './DiffView';
import '../styles/project-versions.css';

export function VersionButton({ source, disabled, className }: {
  source: VersionSource; disabled?: boolean; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const name = source.relative.split('/').at(-1);
  return <>
    <Button type="text" size="small" icon={<BranchesOutlined />} disabled={disabled} className={className}
      title={disabled ? '请先保存文件' : 'Git 版本记录'} aria-label={'版本记录 ' + name} onClick={() => setOpen(true)} />
    {open && <ProjectVersions source={source} close={() => setOpen(false)} />}
  </>;
}

const statusLabels = { A: '新增', D: '删除', M: '修改' };

function BatchCommit({ target, list, close, onSaved }: {
  target: VersionSource['target']; list: ChangeList; close: () => void; onSaved: () => void;
}) {
  const { message } = App.useApp();
  const [checked, setChecked] = useState(new Set<string>());
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const available = list.files.filter(file => !file.staged);
  const all = available.length > 0 && checked.size === available.length;
  async function submit() {
    if (busy || !checked.size) return;
    setBusy(true);
    setError('');
    try {
      const result = await window.electronAPI.projectFiles.versions({
        action: 'saveBatch', target, last: list.last, message: summary,
        files: available.filter(file => checked.has(file.relative)),
      });
      if (!result || 'error' in result) return setError(result?.error || '提交失败');
      message.success(`已将 ${checked.size} 个文件提交到本机仓库`);
      onSaved();
    } catch { setError('无法提交，请刷新后重试'); }
    finally { setBusy(false); }
  }
  return <Modal open centered title="批量提交" width={500} onCancel={() => { if (!busy) close(); }}
    okText={checked.size ? `提交 ${checked.size} 个文件` : '提交'} okButtonProps={{ disabled: !checked.size }}
    onOk={submit} confirmLoading={busy} closable={!busy} keyboard={!busy} cancelButtonProps={{ disabled: busy }}>
    <div className="batch-commit">
      <Checkbox checked={all} indeterminate={!all && checked.size > 0} disabled={busy || !available.length}
        onChange={e => setChecked(new Set(e.target.checked ? available.map(file => file.relative) : []))}>
        全选（{available.length}）
      </Checkbox>
      <div className="batch-files">
        {list.files.map(({ relative, status, staged }) =>
          <Checkbox key={relative} disabled={busy || staged} checked={checked.has(relative)}
            onChange={e => {
              const next = new Set(checked);
              if (e.target.checked) next.add(relative);
              else next.delete(relative);
              setChecked(next);
            }}>
            <span>{relative}</span>
            {staged ? <small>已暂存</small> : <b data-kind={status} title={statusLabels[status]}>{status}</b>}
          </Checkbox>)}
      </div>
      <Input aria-label="批量提交说明" placeholder="提交说明（选填）" value={summary} maxLength={120}
        disabled={busy} onChange={e => setSummary(e.target.value)} />
      {typeof target !== 'string' && <small>提交到本机版本库，远端文件保持不变。</small>}
      {error && <Alert type="error" title={error} />}
    </div>
  </Modal>;
}

export function ProjectChanges({ projectId, target, onIgnored, selected, select, repository, refreshTree }: {
  projectId: string; target: VersionSource['target']; onIgnored: (paths: string[]) => void; selected: string; select: (file: string) => void;
  repository?: { folder: string }; refreshTree: () => void;
}) {
  const [open, setOpen] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const { message, modal } = App.useApp();
  const [timeline, setTimeline] = useState(false);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const viewingCacheHistory = useRef(false);
  const [data, setData] = useState<ChangeList | FileError | GitState | { uninitialized: true }>();
  const [folder, setFolder] = useState<string | null>('');
  const [repositories, setRepositories] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [batch, setBatch] = useState<ChangeList>();
  const reload = useRef<(discover?: boolean) => void>(() => {});
  const expandedList = useRef(false);
  const [initializing, setInitializing] = useState(false);
  async function initialize() {
    if (loading || initializing) return;
    setInitializing(true);
    try {
      if (await confirmGitInit(target, modal)) {
        refreshTree();
        reload.current(true);
      }
    } catch (error) { message.error(error instanceof Error ? error.message : '无法建立 Git 仓库，请检查目录权限'); }
    finally { setInitializing(false); }
  }
  function choose(value: string | null) {
    if (busy || initializing) return;
    expandedList.current = true;
    setOpen(true);
    if (folder === value) return reload.current(true);
    setTimeline(false);
    setFolder(value);
    setData(undefined);
    setFilter('');
    select('');
  }
  useEffect(() => { if (repository) choose(repository.folder); }, [repository]);
  useEffect(() => {
    const api = window.electronAPI.projectFiles;
    const root = projectLocation(target, folder ?? '');
    const visible = () => !document.hidden && section.current?.checkVisibility({ visibilityProperty: true });
    let disposed = false;
    let running = false;
    let pending = false;
    async function read(discover: boolean) {
      if (folder !== null && api.git) {
        const result = await api.git({ action: 'status', target, folder, discover });
        if ('error' in result || 'root' in result || 'uninitialized' in result) return result;
        if (!('cache' in result)) return { error: '无法读取仓库状态' };
      }
      // 时间线只读本机提交，无需定时下载已跟踪文件来比较。
      if (disposed || !expandedList.current || (viewingCacheHistory.current && !discover)) return;
      const result = await api.changes(target);
      if ('uninitialized' in result && result.uninitialized) {
        if (!disposed && folder === null) setFolder('');
        return folder === null ? undefined : { uninitialized: true as const };
      }
      return result;
    }
    // 轮询和点击复用当前查询。任务或编辑在查询中完成时，只补一次最新状态。
    async function refresh(discover = false, changed = false) {
      if (!visible()) { pending = true; return; }
      if (running) { pending ||= changed; return; }
      running = true;
      pending = false;
      setLoading(true);
      try {
        const result = await read(discover);
        if (disposed || !result) return;
        if ('root' in result) {
          const paths = result.ignored ?? [];
          onIgnored(folder ? paths.map(path => folder + '/' + path) : paths);
          if (discover || result.repositories.length) setRepositories(previous =>
            discover && !folder ? result.repositories : [...new Set([...previous, ...result.repositories])]);
        } else if ('uninitialized' in result) onIgnored([]);
        setData(result);
      } catch {
        if (!disposed) setData({ error: '无法查看更改' });
      } finally {
        running = false;
        if (!disposed) {
          if (pending && visible()) void refresh();
          else setLoading(false);
        }
      }
    }
    reload.current = discover => void refresh(discover, true);
    const applied = (event: Event) => {
      if (relativeTo(root, (event as CustomEvent<FileLocation>).detail)) void refresh(false, true);
    };
    const stopTask = window.electronAPI.on(IPC_PROJECT_FILES.TASK_ENDED, payload => {
      const task = payload as ExecutionTarget;
      if (task.projectId !== projectId) return;
      if (typeof target === 'string'
        ? task.kind !== 'local' || task.projectDirectory !== target
        : task.kind !== 'ssh' || targetKey(task) !== targetKey({ kind: 'ssh', projectId, ssh: target })) return;
      void refresh(false, true);
    });
    const resume = () => { if (pending && !running && visible()) void refresh(expandedList.current); };
    const observer = new IntersectionObserver(resume);
    if (section.current) observer.observe(section.current);
    window.addEventListener('smart-edit-applied', applied);
    document.addEventListener('visibilitychange', resume);
    void refresh(expandedList.current);
    const timer = window.setInterval(() => { if (!running && visible()) void refresh(); }, 30_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      observer.disconnect();
      window.removeEventListener('smart-edit-applied', applied);
      document.removeEventListener('visibilitychange', resume);
      stopTask();
    };
  }, [target, projectId, folder, onIgnored]);
  const native = data && 'root' in data ? data : undefined;
  const list = data && 'last' in data ? data : undefined;
  const rows = list?.files.filter(f => f.relative.toLowerCase().includes(filter.toLowerCase())) ?? [];
  const remote = typeof target !== 'string';
  const choices = [...new Set(['', ...repositories, ...(folder ? [folder] : [])])];
  const project = remote ? target.directory : target;
  const rootLabel = native?.prefix ? '上级仓库 · ' + native.root.split('/').at(-1) :
    (remote ? '远端 · ' : '') + (project.split(/[\\/]/).filter(Boolean).at(-1) || project);
  const uninitialized = data && 'uninitialized' in data;
  const cache = remote && (!!list || folder === null);
  const showCache = remote && (folder === null || native?.hasCache || (cache && choices.length > 1));
  const expandLabel = expanded ? '恢复目录和更改' : '展开更改面板';
  const showTimeline = timeline && !!(native || list);
  useEffect(() => {
    viewingCacheHistory.current = showTimeline && !!list;
  }, [showTimeline, list]);
  const count = native ? new Set(native.files.map(f => f.relative)).size : list?.files.length;
  return <div ref={section} className="project-changes" data-timeline={showTimeline} aria-busy={loading || busy} data-open={open} data-expanded={open && expanded}>
    {(loading || busy) && <span className="git-progress" role="progressbar" aria-label={loading ? '正在检查更改' : '正在执行 Git 操作'} />}
    <div className="changes-toolbar">
      <button className="changes-heading" aria-expanded={open} aria-label={open ? '收起更改' : '查看更改'}
        title="Git 更改" disabled={busy || initializing} onClick={() => {
          expandedList.current = !open;
          setOpen(!open);
          select('');
          if (!open) reload.current(true);
        }}>
        <RightOutlined rotate={open ? 90 : 0} /><BranchesOutlined />{open && (native || list) ? 'Git' : '更改'}
        {!open && native && <span>{count}</span>}
      </button>
      {open && (showCache || choices.length > 1 || native?.prefix) &&
        <Select size="small" variant="borderless" aria-label="选择 Git 仓库" disabled={busy || initializing} className="git-repository"
          popupMatchSelectWidth={240}
          value={cache ? 'cache' : 'repo:' + folder} onChange={key => choose(key === 'cache' ? null : key.slice(5))}
          options={[...choices.map(name => ({ value: 'repo:' + name, label: name || rootLabel })),
            ...(showCache ? [{ value: 'cache', label: '本机缓存' }] : [])]} />}
      {open && native && remote && !showCache && choices.length === 1 && !native.prefix && <small>远端仓库</small>}
      {open && cache && !showCache && choices.length === 1 && <small>本机缓存</small>}
      {open && (native || list || uninitialized) && <Button size="small" type="text" icon={<ReloadOutlined />}
        title="刷新 Git 状态" aria-label="刷新 Git 状态" loading={loading} disabled={loading || busy || initializing}
        onClick={() => { reload.current(true); if (showTimeline) setHistoryRefresh(n => n + 1); }} />}
      {open && (native || showTimeline) && <Button size="small" type="text" title={expandLabel} aria-label={expandLabel}
        icon={expanded ? <CompressOutlined /> : <ExpandOutlined />} onClick={() => setExpanded(value => !value)} />}
      {open && !showTimeline && list && rows.length > 0 && <Button type="link" size="small" disabled={!rows.some(file => !file.staged)}
        onClick={() => setBatch({ ...list, files: rows })}>批量提交</Button>}
    </div>
    {open && (native || list) && <Segmented size="small" block aria-label="Git 视图" disabled={busy}
      value={showTimeline ? 'history' : 'changes'} options={[
        { label: '更改 ' + count, value: 'changes' }, { label: '时间线', value: 'history' },
      ]} onChange={value => {
        select('');
        setTimeline(value === 'history');
        if (list && value === 'changes') reload.current(true);
      }} />}
    {open && showTimeline && <GitTimeline
      key={JSON.stringify([folder, native?.root, native?.branch, native?.head, list?.last, historyRefresh])}
      target={target} folder={folder ?? ''} root={native?.root ?? project} head={native?.head ?? list?.last ?? ''}
      branch={native?.branch ?? ''} cache={!!list} restricted={!!native?.prefix}
      busy={busy} setBusy={setBusy} refresh={tree => {
        setTimeline(false);
        if (tree) refreshTree();
        reload.current(true);
      }} />}
    {open && uninitialized && !loading &&
      <Button size="small" icon={<BranchesOutlined />} loading={initializing} disabled={loading} onClick={initialize}
        title={remote ? '在本机建立远端文件的版本缓存' : '在项目目录建立 Git 仓库'}>
        {remote ? '建立 Git 仓库（本机缓存）' : '建立 Git 仓库'}
      </Button>}
    {batch && <BatchCommit target={target} list={batch} close={() => setBatch(undefined)}
      onSaved={() => { setBatch(undefined); select(''); reload.current(); }} />}
    {open && native && <GitPanel key={native.root + native.branch} target={target} folder={folder ?? ''} state={native}
      busy={busy} setBusy={setBusy} loading={loading} historyOpen={!!selected}
      refresh={tree => { if (tree) refreshTree(); reload.current(); }} />}
    {open && !native && !showTimeline && <>
    {list && (list.files.length > 8 || filter) && <Input size="small" prefix={<SearchOutlined />} allowClear
      placeholder="筛选文件" value={filter} onChange={e => setFilter(e.target.value)} />}
    {data && 'error' in data ? <div role="alert" className="remote-state">{data.error}
      <Button type="link" size="small" disabled={loading} onClick={() => reload.current()}>重试</Button>
    </div> : list &&
      <div className="changes-scroll">
        {list.notice && <div className="remote-state">{list.notice}</div>}
        {!rows.length && !list.notice && <div className="history-empty">{filter ? '无匹配文件' : '暂无更改'}</div>}
        {rows.map(({ relative, status }) => {
          const split = relative.lastIndexOf('/');
          return <button className="change-file" key={relative} title={relative} data-kind={status}
            aria-pressed={selected === relative} onClick={() => select(relative)}>
            <FileOutlined /><span>{relative.slice(split + 1)}{split > 0 && <small>{relative.slice(0, split)}</small>}</span>
            <b title={statusLabels[status]} aria-label={statusLabels[status]}>{status}</b>
          </button>;
        })}
      </div>}
    </>}
    {selected && <ProjectVersions key={selected} source={{ target, relative: selected }} close={() => select('')}
      afterSave={() => reload.current()} />}
  </div>;
}

function ProjectVersions({ source, close, afterSave }: { source: VersionSource; close: () => void; afterSave?: () => void }) {
  const sidebar = usePaneSide('sidebar');
  const [view, setView] = useState<VersionView>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<VersionRequest['action']>();
  const sequence = useRef(0);
  const remote = typeof source.target !== 'string';
  async function load(request: VersionRequest) {
    const id = ++sequence.current;
    setError('');
    setPending(request.action);
    try {
      const result = await window.electronAPI.projectFiles.versions(request);
      if (id !== sequence.current) return;
      if (!result || 'error' in result) {
        setError(result?.error ?? '无法读取版本记录');
        setView(undefined);
        return;
      }
      if (request.action === 'save') { setMessage(''); afterSave?.(); }
      setView(result);
    } catch {
      if (id === sequence.current) { setError('无法访问版本库'); setView(undefined); }
    } finally {
      if (id === sequence.current) setPending(undefined);
    }
  }
  const refresh = (ref?: string) => load({ ...source, action: 'compare', ref });
  useEffect(() => {
    void refresh();
    return () => { sequence.current++; };
  }, []);
  const saving = pending === 'save';
  return <Drawer open className="project-versions" placement={sidebar === 'right' ? 'left' : 'right'}
    size={afterSave ? 'calc(100vw - min(30vw, var(--sidebar-width, clamp(228px, 18vw, 276px))))' : 'max(85vw, min(64rem, 100vw))'}
    mask={!afterSave}
    title={<div className="version-heading"><BranchesOutlined />版本记录<span title={source.relative}>{source.relative}</span></div>}
    closable={saving ? false : { placement: 'end' }} keyboard={!saving} onClose={close}
    footer={<div className="version-footer">
      <span>{remote ? 'Git · 本机缓存' : 'Git · 本机项目'}</span>
      {view?.changed && <Input aria-label="提交说明" placeholder="提交说明（选填）" maxLength={120}
        value={message} onChange={e => setMessage(e.target.value)} disabled={!!pending} />}
      <Button autoFocus onClick={close} disabled={saving}>关闭</Button>
      {view?.changed && <Button type="primary" loading={saving} disabled={!!pending}
        onClick={() => load({ ...source, action: 'save', message, last: view.last, version: view.version })}>
        提交此文件</Button>}
    </div>}>
    <div className="version-toolbar">
      <strong>{remote ? '远端文件' : '本机文件'}</strong>
      {!!view?.history.length && <>与<Select aria-label="对比版本" value={view.ref} onChange={refresh}
        disabled={!!pending} options={view.history.map(item => ({
          value: item.id, label: new Date(item.time).toLocaleString() + ' · ' + item.message + ' · ' + item.id.slice(0, 7),
        }))} /></>}
      <Button type="text" icon={<ReloadOutlined />} aria-label="刷新版本" title="刷新版本"
        disabled={!!pending} loading={pending === 'compare'} onClick={() => refresh()} />
    </div>
    {error ? <Alert type="warning" title={error} /> : <div className="version-comparison" aria-busy={!!pending}>
      {view?.patch ? <DiffView key={view.ref} patch={view.patch} full
        leftLabel={view.ref ? '所选版本 · ' + view.ref.slice(0, 7) : '原版本'} rightLabel={remote ? '远端文件' : '本机文件'} />
        : <div role="status">{view ? view.notice : <Spin aria-label="正在读取版本" />}</div>}
    </div>}
  </Drawer>;
}
