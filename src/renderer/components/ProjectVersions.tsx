import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Drawer, Input, Select, Spin } from 'antd';
import { BranchesOutlined, FileOutlined, ReloadOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import type { ChangeList, FileError, VersionRequest, VersionSource, VersionView } from '@shared/project-files';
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

export function ProjectChanges({ target, revision, selected, select }: {
  target: VersionSource['target']; revision: number; selected: string; select: (file: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ChangeList | FileError>();
  const [filter, setFilter] = useState('');
  const [refresh, reload] = useState(0);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setData(undefined);
    window.electronAPI.projectFiles.changes(target).then(result => {
      if (active) setData(result);
    }, () => { if (active) setData({ error: '无法查看更改' }); });
    return () => { active = false; };
  }, [open, target, revision, refresh]);
  const list = data && 'files' in data ? data : undefined;
  const rows = list?.files.filter(f => f.relative.toLowerCase().includes(filter.toLowerCase())) ?? [];
  return <div className="project-changes" data-open={open}>
    <button className="changes-heading" aria-expanded={open} aria-label={open ? '收起更改' : '查看更改'}
      title="Git 更改" onClick={() => { setOpen(!open); select(''); }}>
      <RightOutlined rotate={open ? 90 : 0} /><BranchesOutlined />更改
      {open && <span>{list?.files.length}</span>}
    </button>
    {open && <>
    {list && (list.files.length > 8 || filter) && <Input size="small" prefix={<SearchOutlined />} allowClear
      placeholder="筛选文件" value={filter} onChange={e => setFilter(e.target.value)} />}
    {!data ? <Spin /> : 'error' in data ? <div role="alert" className="remote-state">{data.error}</div> :
      <div className="changes-scroll">
        {data.notice && <div className="remote-state">{data.notice}</div>}
        {!rows.length && !data.notice && <div className="history-empty">{filter ? '无匹配文件' : '暂无更改'}</div>}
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
      afterSave={() => reload(n => n + 1)} />}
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
    size={afterSave ? 'calc(100vw - min(30vw, var(--sidebar-width, clamp(228px, 18vw, 276px))))' : 'min(980px, 100vw)'}
    mask={!afterSave}
    title={<div className="version-heading"><BranchesOutlined />版本记录<span title={source.relative}>{source.relative}</span></div>}
    closable={!saving} keyboard={!saving} onClose={close}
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
        disabled={!!pending} onClick={() => refresh()} />
    </div>
    {error ? <Alert type="warning" title={error} /> : <Spin spinning={!!pending}>
      <div className="version-comparison">
        {view?.patch ? <DiffView key={view.ref} patch={view.patch} /> :
          <div role="status">{view?.notice}</div>}
      </div>
    </Spin>}
  </Drawer>;
}
