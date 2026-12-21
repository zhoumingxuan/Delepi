import { useContext, useEffect, useState } from 'react';
import { App, Button, Drawer, Dropdown, Input, Spin } from 'antd';
import { SyncOutlined, ArrowUpOutlined, BranchesOutlined, CheckOutlined, CloudDownloadOutlined,
  FileOutlined, MinusOutlined, MoreOutlined, PlusOutlined, SearchOutlined, UndoOutlined } from '@ant-design/icons';
import { canDiscard, type GitAction, type GitItem, type GitState, type VersionSource } from '@shared/project-files';
import { usePaneSide } from './DockLayout';
import { DiffView } from './DiffView';
import { EditingFiles } from '../lib/editing-files';

type Repo = { target: VersionSource['target']; folder: string; state: GitState };
type Props = Repo & {
  busy: boolean; setBusy: (busy: boolean) => void; loading: boolean; historyOpen: boolean;
  refresh: (tree?: boolean) => void;
};
const labels = { A: '新增', M: '修改', D: '删除', U: '未跟踪', C: '冲突' };
const verbs = { stage: '暂存', unstage: '取消暂存', restore: '放弃更改', commit: '提交', fetch: '获取', pull: '拉取', sync: '同步', push: '推送', publish: '发布分支' };
const same = (a: GitItem | undefined, b: GitItem) => a?.relative === b.relative && a.staged === b.staged;

function GitDiff({ target, folder, state, file, close }: Repo & { file: GitItem; close: () => void }) {
  const sidebar = usePaneSide('sidebar');
  const [detail, setDetail] = useState<{ patch?: string; notice?: string }>();
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let active = true;
    // 同一文件轮询时保留当前位置，切换文件由 key 重置整个对比。
    setLoading(true);
    window.electronAPI.projectFiles.git({ action: 'diff', file, target, folder, root: state.root }).then(result => {
      if (active) setDetail('patch' in result || 'notice' in result ? result :
        { notice: 'error' in result ? result.error : '无法读取差异' });
    }, () => { if (active) setDetail({ notice: '无法读取差异' }); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [target, folder, state, file]);
  const labels = detail?.notice?.split(' → ') ?? (file.staged ? ['上次提交', '暂存区'] : ['暂存区', '工作区']);
  return <Drawer open className="project-versions" mask={false} placement={sidebar === 'right' ? 'left' : 'right'}
    size="calc(100vw - min(30vw, var(--sidebar-width, clamp(228px, 18vw, 276px))))"
    title={<div className="version-heading"><BranchesOutlined />{file.staged ? '已暂存' : '未暂存'}
      {loading && detail && <Spin size="small" delay={200} />}
      <span title={file.relative}>{file.relative}</span></div>} onClose={close}>
    <div className="version-comparison" aria-busy={loading}>{detail?.patch
      ? <DiffView patch={detail.patch} full leftLabel={labels[0]} rightLabel={labels[1]} />
      : <div role="status">{detail ? detail.notice : <Spin aria-label="正在读取差异" />}</div>}</div>
  </Drawer>;
}

export function GitPanel({ target, folder, state, busy, setBusy, loading, historyOpen, refresh }: Props) {
  const { message, modal } = App.useApp();
  const editors = useContext(EditingFiles);
  const [summary, setSummary] = useState('');
  const [selected, select] = useState<GitItem>();
  const [filter, setFilter] = useState('');
  const [pending, setPending] = useState<GitAction>();
  const { files, branch, remotes, remote, upstream, ahead, behind } = state;
  const staged = files.filter(file => file.staged);
  const blocked = busy || loading;
  const sync = !!branch && !!state.head && !state.conflicts && !state.prefix;
  const reason = state.outside ? '项目外有已暂存的更改，请在仓库根目录提交' :
    state.conflicts ? '请先解决冲突并暂存' : !branch ? '当前未检出分支' :
    !staged.length ? '请先暂存要提交的文件' : !summary.trim() ? '请填写提交说明' : '';
  const diff = selected && files.find(item => same(selected, item));
  useEffect(() => { if (historyOpen || !diff) select(undefined); }, [historyOpen, diff]);

  async function run(action: GitAction, paths?: string[], destination = remote) {
    if (blocked) return;
    setBusy(true);
    setPending(action);
    const { root, head, index } = state;
    let refreshTree = false;
    try {
      const request = {
        action, target, folder, expected: { root, branch, head, index, remote, destination: state.destination },
        paths, message: action === 'commit' ? summary : undefined, remote: destination,
      };
      let result = await window.electronAPI.projectFiles.git(request);
      if ('restoreVersion' in result && paths?.length) {
        const opened = paths.some(path => editors.inUse(target, folder ? folder + '/' + path : path));
        if (opened) return message.warning('请先关闭要放弃更改的文件');
        const deleting = new Set(result.untracked);
        const local = typeof target === 'string';
        const onlyDelete = deleting.size === paths.length;
        const removal = local ? '移至回收站' : '永久删除';
        const ok = await modal.confirm({
          title: onlyDelete ? '删除 ' + paths.length + ' 个未跟踪文件？' : '放弃 ' + paths.length + ' 个文件的更改？',
          content: <>
            <div className="git-restore-paths">{paths.map(path =>
              <div key={path}><span data-remove={deleting.has(path)}>{deleting.has(path) ? removal : '还原'}</span>{path}</div>)}</div>
            {!onlyDelete && <div>已跟踪文件将恢复到暂存区版本，未暂存的修改会丢失。</div>}
            {!!deleting.size && !local && <div>远端未跟踪文件将永久删除，无法撤销。</div>}
          </>,
          okText: onlyDelete ? removal : '放弃更改', cancelText: '取消', okButtonProps: { danger: true }, autoFocusButton: 'cancel',
        });
        if (!ok) return;
        result = await window.electronAPI.projectFiles.git({ ...request, restoreVersion: result.restoreVersion });
      }
      if ('error' in result) message.error(result.error);
      else if ('done' in result) {
        refreshTree = action === 'pull' || action === 'restore' || !!result.worktreeChanged;
        if (action === 'commit') setSummary('');
        if (action !== 'stage' && action !== 'unstage') message.success(verbs[action] + '完成');
      }
    } catch { message.error(verbs[action] + '未完成，请刷新核对'); }
    finally {
      setPending(undefined);
      setBusy(false);
      refresh(refreshTree);
    }
  }

  function group(isStaged: boolean) {
    const rows = files.filter(f => f.staged === isStaged && f.relative.toLowerCase().includes(filter.toLowerCase()));
    if (!rows.length) return null;
    const action = isStaged ? 'unstage' : 'stage';
    const icon = isStaged ? <MinusOutlined /> : <PlusOutlined />;
    const all = verbs[action] + (filter ? '筛选结果' : '全部');
    const restorable = rows.filter(canDiscard);
    const restore = (paths: string[], title: string) => <Button type="text" size="small" aria-label={title}
      className="git-restore" title={title} icon={<UndoOutlined />} disabled={blocked} onClick={() => run('restore', paths)} />;
    return <section className="git-group">
      <div className="git-line git-heading">
        <strong>{isStaged ? '已暂存' : '未暂存'}</strong><span>{rows.length}</span>
        {restorable.length > 1 && restore(restorable.map(f => f.relative), filter ? '放弃筛选结果中的更改' : '放弃全部未暂存更改')}
        <Button type="text" size="small" aria-label={all} title={all} icon={icon} disabled={blocked}
          onClick={() => run(action, rows.map(row => row.relative))} />
      </div>
      {rows.map(file => {
        const { relative, status } = file;
        const split = relative.lastIndexOf('/');
        const active = same(diff, file);
        return <div className="git-line git-file" key={relative} data-active={active}>
          <button className="change-file" data-kind={status} title={relative} aria-pressed={active}
            onClick={() => select(file)}>
            <FileOutlined /><span><span className="git-name">{relative.slice(split + 1)}</span>{split > 0 && <small>{relative.slice(0, split)}</small>}</span>
            <b title={labels[status]} aria-label={labels[status]}>{status}</b>
          </button>
          {canDiscard(file) && restore([relative], '放弃更改 ' + relative)}
          <Button type="text" size="small" title={verbs[action]} aria-label={verbs[action] + ' ' + relative}
            disabled={blocked} icon={icon} onClick={() => run(action, [relative])} />
        </div>;
      })}
    </section>;
  }

  const canPull = sync && !!remote && !files.length;
  const canPush = sync && !!remote && !behind && ahead > 0;
  const syncTitle = state.prefix ? '请在仓库根目录同步' : files.length ? '请先处理未提交的更改' :
    '从 ' + upstream + ' 拉取并推送本地提交';
  const publish = !upstream && (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : '');
  const pushTitle = state.prefix ? '请在仓库根目录推送' : behind ? '请先拉取上游更改' :
    !ahead ? '没有待推送的提交' : '推送 ' + ahead + ' 个提交到 ' + upstream;
  const visible = files.some(f => f.relative.toLowerCase().includes(filter.toLowerCase()));
  return <div className="git-panel">
    <div className="git-line git-branch">
      <BranchesOutlined />
      <span title={state.root + (upstream ? ' → ' + upstream : '')}>{branch || state.head.slice(0, 8)}</span>
      {!!remote && <span className="git-tracking" title={upstream + ' · 待拉取 ' + behind + '，待推送 ' + ahead}>
        ↓{behind} ↑{ahead}
      </span>}
      {!!remotes.length && <Dropdown trigger={['click']} disabled={blocked} menu={{ items: [
        ...remotes.map(name => ({ key: 'fetch:' + name, icon: <CloudDownloadOutlined />, label: '获取 ' + name,
          disabled: !!state.prefix, onClick: () => run('fetch', undefined, name) })),
        ...(upstream ? [
          { key: 'pull', label: '拉取 ' + upstream, disabled: !canPull, onClick: () => run('pull') },
          { key: 'push', label: '推送到 ' + upstream, disabled: !canPush, onClick: () => run('push') },
        ] : remotes.map(name => ({ key: 'publish:' + name, label: '发布分支到 ' + name,
          disabled: !sync, onClick: () => run('publish', undefined, name) }))),
      ] }}>
        <Button type="text" size="small" icon={<MoreOutlined />} aria-label="更多 Git 操作" title="更多 Git 操作" />
      </Dropdown>}
    </div>
    {!!remote && <div className="git-actions">
      <Button size="small" type="text" icon={<SyncOutlined />} aria-label="同步" title={syncTitle} loading={pending === 'sync'}
        disabled={blocked || !canPull} onClick={() => run('sync')}>同步</Button>
      <Button size="small" type="text" icon={<ArrowUpOutlined />} aria-label="推送" title={pushTitle} loading={pending === 'push'}
        disabled={blocked || !canPush} onClick={() => run('push')}>推送</Button>
    </div>}
    {publish && <Button size="small" type="text" block icon={<ArrowUpOutlined />} loading={pending === 'publish'}
      disabled={blocked || !sync} title={state.prefix ? '请在仓库根目录发布分支' :
        !state.head ? '请先提交更改' : '推送当前分支并设置上游'}
      onClick={() => run('publish', undefined, publish)}>发布分支到 {publish}</Button>}
    <div className="git-line git-commit">
      <Input size="small" value={summary} aria-label="提交说明" maxLength={500} disabled={busy}
        placeholder="提交说明" onChange={e => setSummary(e.target.value)} />
      <Button size="small" type="primary" icon={<CheckOutlined />} loading={pending === 'commit'}
        title={reason || '提交全部已暂存的更改'} disabled={blocked || !!reason} onClick={() => run('commit')}>
        提交{staged.length ? ' ' + staged.length : ''}</Button>
    </div>
    {(state.outside || state.conflicts || !branch) && <div className="remote-state">{reason}</div>}
    {(files.length > 8 || filter) && <Input size="small" prefix={<SearchOutlined />} allowClear
      placeholder="筛选文件" value={filter} onChange={e => setFilter(e.target.value)} />}
    {group(true)}{group(false)}
    {!visible && <div className="history-empty">{filter ? '无匹配文件' : '没有未提交的更改'}</div>}
    {diff && !historyOpen && <GitDiff key={diff.relative + ':' + diff.staged} state={state} folder={folder} target={target}
      file={diff} close={() => select(undefined)} />}
  </div>;
}
