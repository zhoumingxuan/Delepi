import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { App, Button, Drawer, Dropdown, Input, Listy, Segmented, Spin } from 'antd';
import { SyncOutlined, ArrowUpOutlined, BranchesOutlined, CheckOutlined, CloudDownloadOutlined, DiffOutlined,
  FileOutlined, MergeOutlined, MinusOutlined, MoreOutlined, PlusOutlined, RightOutlined, SearchOutlined, UndoOutlined } from '@ant-design/icons';
import { canDiscard, type GitAction, type GitExpected, type GitItem, type GitState, type VersionSource } from '@shared/project-files';
import { GitConflictEditor } from './GitConflictEditor';
import { GitBranchDialog, type BranchMode } from './GitBranchDialog';
import { usePaneSide } from './DockLayout';
import { DiffFileNav } from './DiffFileNav';
import { DiffView } from './DiffView';
import { EditingFiles } from '../lib/editing-files';

type Repo = { target: VersionSource['target']; folder: string; state: GitState };
type Props = Repo & {
  busy: boolean; setBusy: (busy: boolean) => void; loading: boolean; historyOpen: boolean;
  refresh: (tree?: boolean) => void;
};
const labels = { A: '新增', M: '修改', D: '删除', U: '未跟踪', C: '冲突' };
const verbs = { stage: '暂存', unstage: '取消暂存', restore: '放弃更改', commit: '提交', fetch: '获取', pull: '拉取', sync: '同步', push: '推送', publish: '发布分支', merge: '合并', abortMerge: '中止合并' };
const same = (a: GitItem | undefined, b: GitItem) => a?.relative === b.relative && a.staged === b.staged;
const gitGroup = (file: GitItem) => file.status === 'C' ? 'conflict' : file.staged ? 'staged' : 'working';
const actionClasses = { content: 'git-action-label' };

// 每组独立滚动。只虚拟化文件行，分组操作始终作用于完整的筛选结果。
function GitRows({ rows, render }: { rows: GitItem[]; render: (file: GitItem) => ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(1);
  useLayoutEffect(() => {
    const node = viewport.current!;
    const measure = () => setHeight(Math.max(1, node.clientHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div ref={viewport} className="git-rows" style={{ height: rows.length * 28 }}>
    <Listy items={rows} rowKey="relative" height={height} virtual
      classNames={{ item: 'git-entry' }} itemRender={render} />
  </div>;
}

function GitDiffFile({ target, folder, state, file, queue }: Repo & {
  file: GitItem; queue: RefObject<Promise<void>>;
}) {
  const [detail, setDetail] = useState<{ patch?: string; notice?: string }>();
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    setLoading(true);
    // 快速切换时跳过尚未发送的旧请求，已发送的结果只交给原文件。
    queue.current = queue.current.then(async () => {
      if (!active) return;
      try {
        const result = await window.electronAPI.projectFiles.git({ action: 'diff', file, target, folder, root: state.root });
        if (active) setDetail('patch' in result || 'notice' in result ? result :
          { notice: 'error' in result ? result.error : '无法读取差异' });
      } catch {
        if (active) setDetail({ notice: '无法读取差异' });
      } finally {
        if (active) setLoading(false);
      }
    });
    return () => { active = false; };
  }, [target, folder, state, file, queue]);
  const sides = detail?.notice?.split(' → ') ?? (file.staged ? ['上次提交', '暂存区'] : ['暂存区', '工作区']);
  return <article className="git-diff-file" aria-busy={loading}>
    {detail?.patch
      ? <DiffView patch={detail.patch} full leftLabel={sides[0]} rightLabel={sides[1]} />
      : <div className="git-diff-notice" role="status">{detail?.notice ?? <><Spin size="small" delay={200} />正在读取差异…</>}</div>}
  </article>;
}

function GitDiff({ file, select, ...repo }: Repo & { file: GitItem; select: (file?: GitItem) => void }) {
  const sidebar = usePaneSide('sidebar');
  const queue = useRef(Promise.resolve());
  const { files } = repo.state;
  // 文件顺序与侧栏一致。同一路径只计一次，暂存区和工作区分别比较。
  const paths = useMemo(() => [...new Set([
    ...files.filter(f => f.status === 'C'), ...files.filter(f => f.staged), ...files,
  ].map(f => f.relative))], [files]);
  const other = files.find(item => item.relative === file.relative && item.staged !== file.staged);
  const title = <DiffFileNav paths={paths} index={paths.indexOf(file.relative)} select={index => {
    const matches = files.filter(item => item.relative === paths[index]);
    select(matches.find(item => item.staged === file.staged) ?? matches[0]);
  }}>
    {other ? <Segmented size="small" aria-label="对比范围" value={file.staged ? '已暂存' : '未暂存'}
      options={['已暂存', '未暂存']} onChange={() => select(other)} /> :
      <span className="git-diff-scope">{file.status === 'C' ? '合并冲突' : file.staged ? '已暂存' : '未暂存'}</span>}
  </DiffFileNav>;
  return <Drawer open className="project-versions git-diff" mask={false} closable={{ placement: 'end' }}
    placement={sidebar === 'right' ? 'left' : 'right'}
    size="calc(100vw - min(30vw, var(--sidebar-width, clamp(228px, 18vw, 276px))))"
    title={title} onClose={() => select()}>
    <GitDiffFile key={file.relative + ':' + file.staged} {...repo} file={file} queue={queue} />
  </Drawer>;
}

export function GitPanel({ target, folder, state, busy, setBusy, loading, historyOpen, refresh }: Props) {
  const { message, modal } = App.useApp();
  const editors = useContext(EditingFiles);
  const [summary, setSummary] = useState('');
  const [selected, select] = useState<GitItem>();
  const [conflict, resolveFile] = useState<{ path: string; expected: GitExpected }>();
  const [branchDialog, showBranches] = useState<BranchMode>();
  const [filter, setFilter] = useState('');
  const [pending, setPending] = useState<GitAction>();
  const { files, root, branch, head, index, remotes, remote, upstream, ahead, behind, mergeHead, destination } = state;
  const expected = { root, branch, head, index, remote, destination, mergeHead };
  const staged = useMemo(() => files.filter(file => file.staged), [files]);
  const [collapsed, setCollapsed] = useState<Partial<Record<ReturnType<typeof gitGroup>, boolean>>>({});
  const blocked = busy || loading;
  const sync = !!branch && !!head && !state.conflicts && !state.prefix && !mergeHead;
  const diverged = ahead > 0 && behind > 0;
  const reason = state.outside ? '项目外有已暂存的更改，请在仓库根目录提交' :
    state.conflicts ? '请先解决合并冲突' : !branch ? '当前未检出分支' :
    mergeHead ? (state.prefix ? '请在仓库根目录提交合并' : '') :
    !staged.length ? '请先暂存要提交的文件' : !summary.trim() ? '请填写提交说明' : '';
  const diff = selected && (files.find(item => same(selected, item)) ?? files.find(item => item.relative === selected.relative));
  useEffect(() => {
    if (historyOpen || !diff) select(undefined);
    else if (!same(selected, diff)) select(diff);
  }, [historyOpen, diff, selected]);

  async function run(action: GitAction, paths?: string[], remoteName = remote, revision?: string) {
    if (busy || (loading && !revision)) return;
    const confirmMerge = () => modal.confirm({
      title: '将 ' + upstream + ' 合并到 ' + branch + '？',
      content: files.length ? '未提交的修改将在合并后恢复。如有冲突，可逐个文件处理。不会推送到远程仓库。'
        : '合并后保留双方提交。如有冲突，可逐个文件处理。不会推送到远程仓库。',
      okText: '合并', cancelText: '取消',
    });
    if (action === 'merge' && !revision && !await confirmMerge()) return;
    if (action === 'abortMerge' && !await modal.confirm({
      title: '中止合并？', content: 'Git 将尝试恢复合并前的状态。已处理的冲突和合并期间的修改可能丢失。',
      okText: '中止合并', cancelText: '取消', okButtonProps: { danger: true }, autoFocusButton: 'cancel',
    })) return;
    setBusy(true);
    setPending(action);
    let refreshTree = false;
    try {
      const request = {
        action, target, folder, expected: action === 'merge' ? { ...expected, files } : expected, revision,
        paths, message: action === 'commit' ? summary : undefined, remote: remoteName,
      };
      let result = await window.electronAPI.projectFiles.git(request);
      if ('diverged' in result) {
        if (!await confirmMerge()) return;
        action = 'merge';
        setPending(action);
        result = await window.electronAPI.projectFiles.git({ ...request, action });
      }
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
        if (result.conflicts) {
          setFilter('');
          message.warning({ key: 'git-conflicts', content: result.restored ? '恢复本地修改时发生冲突，请在“合并冲突”中处理' : '合并暂停，请在“合并冲突”中处理文件' });
        } else if (action === 'merge' && !result.worktreeChanged) message.info('已是最新版本');
        else if (action !== 'stage' && action !== 'unstage') message.success(verbs[action] + '完成');
      }
    } catch { message.error(verbs[action] + '未完成，请刷新核对'); }
    finally {
      setPending(undefined);
      setBusy(false);
      refresh(refreshTree);
    }
  }

  const visible = useMemo(() => {
    const query = filter.toLowerCase();
    const groups: Record<ReturnType<typeof gitGroup>, GitItem[]> = { conflict: [], staged: [], working: [] };
    for (const file of files) {
      if (!query || file.relative.toLowerCase().includes(query)) groups[gitGroup(file)].push(file);
    }
    return [groups.conflict, groups.staged, groups.working].filter(rows => rows.length);
  }, [files, filter]);

  const restore = (paths: string[], title: string) => <Button type="text" size="small" aria-label={title}
    className="git-restore" title={title} icon={<UndoOutlined />} disabled={blocked} onClick={() => run('restore', paths)} />;

  function renderGroup(rows: GitItem[]) {
    const kind = gitGroup(rows[0]);
    const isStaged = kind === 'staged';
    const conflicts = kind === 'conflict';
    const action = isStaged ? 'unstage' : 'stage';
    const icon = isStaged ? <MinusOutlined /> : <PlusOutlined />;
    const all = verbs[action] + (filter ? '筛选结果' : '全部');
    const restorable = rows.filter(canDiscard);
    const title = conflicts ? '合并冲突' : isStaged ? '已暂存' : '未暂存';
    const open = !collapsed[kind];
    return <section key={kind} className="git-section" aria-label={title} data-group={kind} data-open={open}>
      <div className="git-line git-heading">
        <button className="git-toggle" aria-expanded={open} onClick={() => setCollapsed(prev => ({ ...prev, [kind]: open }))}>
          <RightOutlined rotate={open ? 90 : 0} />{title}<span>{rows.length}</span>
        </button>
        {open && restorable.length > 1 && restore(restorable.map(f => f.relative), filter ? '放弃筛选结果中的更改' : '放弃全部未暂存更改')}
        {open && !conflicts && <Button type="text" size="small" aria-label={all} title={all} icon={icon} disabled={blocked}
          onClick={() => run(action, rows.map(row => row.relative))} />}
      </div>
      {open && <GitRows rows={rows} render={fileRow} />}
    </section>;
  }

  function fileRow(file: GitItem) {
    const { relative, status } = file;
    const action = file.staged ? 'unstage' : 'stage';
    const split = relative.lastIndexOf('/');
    const active = same(diff, file) || conflict?.path === relative;
    const openConflict = () => {
      message.destroy('git-conflicts');
      select(undefined);
      resolveFile({ path: relative, expected });
    };
    return <div className="git-line git-file" data-active={active}>
      <Button type="text" size="small" icon={<FileOutlined />} className="change-file" data-kind={status}
        title={relative} aria-pressed={active} disabled={status === 'C' && busy}
        onClick={() => status === 'C' ? openConflict() : select(file)}>
        <span className="git-path"><span className="git-name">{relative.slice(split + 1)}</span>{split > 0 && <small>{relative.slice(0, split)}</small>}</span>
        <b title={labels[status]} aria-label={labels[status]}>{status}</b>
      </Button>
      {canDiscard(file) && restore([relative], '放弃更改 ' + relative)}
      {status === 'C' ? <Button type="link" size="small" disabled={busy} title={'解决冲突 ' + relative}
        onClick={openConflict}>解决</Button> :
        <Button type="text" size="small" title={verbs[action]} aria-label={verbs[action] + ' ' + relative}
          disabled={blocked} icon={file.staged ? <MinusOutlined /> : <PlusOutlined />} onClick={() => run(action, [relative])} />}
    </div>;
  }

  const canMerge = sync && !!remote;
  const canPull = canMerge && !files.length;
  const offerMerge = diverged || files.length > 0;
  const canPush = sync && !!remote && !behind && ahead > 0;
  const syncTitle = state.prefix ? '请在仓库根目录同步' : files.length ? '请先处理未提交的更改' :
    '从 ' + upstream + ' 拉取并推送本地提交';
  const publish = !upstream && (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : '');
  const pushTitle = state.prefix ? '请在仓库根目录推送' : behind ? '请先拉取上游更改' :
    !ahead ? '没有待推送的提交' : '推送 ' + ahead + ' 个提交到 ' + upstream;
  return <div className="git-panel">
    <div className="git-operations">
      <div className="git-line git-branch">
        <BranchesOutlined />
        <Button type="text" size="small" className="git-current-branch" aria-label={'切换分支 ' + branch}
          title={state.root + (upstream ? ' → ' + upstream : '')} disabled={!sync || blocked}
          onClick={() => showBranches('switch')}>{branch || state.head.slice(0, 8)}</Button>
        {!!remote && <span className="git-tracking" title={upstream + ' · 待拉取 ' + behind + '，待推送 ' + ahead}>
          ↓{behind} ↑{ahead}
        </span>}
        {!!files.length && <Button type="text" size="small" icon={<DiffOutlined />} aria-label="查看文件差异"
          title="查看文件差异" onClick={() => select(diff ?? staged[0] ?? files[0])} />}
        {!mergeHead && <Dropdown trigger={['click']} disabled={blocked} menu={{ items: [
          { key: 'merge', label: '合并…', icon: <MergeOutlined />, disabled: !sync, onClick: () => showBranches('merge') },
          { key: 'create', label: '新建分支…', icon: <BranchesOutlined />, disabled: !sync, onClick: () => showBranches('create') },
          ...remotes.map(name => ({ key: 'fetch:' + name, icon: <CloudDownloadOutlined />, label: '获取 ' + name,
            disabled: !!state.prefix, onClick: () => run('fetch', undefined, name) })),
          ...(upstream ? [
            { key: 'pull', label: '拉取 ' + upstream, disabled: !canMerge, onClick: () => run(files.length ? 'merge' : 'pull') },
            { key: 'push', label: '推送到 ' + upstream, disabled: !canPush, onClick: () => run('push') },
          ] : remotes.map(name => ({ key: 'publish:' + name, label: '发布分支到 ' + name,
            disabled: !sync, onClick: () => run('publish', undefined, name) }))),
        ] }}>
          <Button type="text" size="small" icon={<MoreOutlined />} aria-label="更多 Git 操作" title="更多 Git 操作" />
        </Dropdown>}
      </div>
      {mergeHead && <div className="git-line git-merge-state"><MergeOutlined /><span>正在合并</span>
        <Button type="text" size="small" danger disabled={blocked || !!state.prefix} loading={pending === 'abortMerge'}
          onClick={() => run('abortMerge')}>中止合并</Button></div>}
      {!!remote && !mergeHead && !state.conflicts && <div className="git-actions">
        {offerMerge ? <Button size="small" type="text" classNames={actionClasses} icon={<MergeOutlined />} aria-label="合并上游" title={canMerge ? '获取并合并 ' + upstream : syncTitle}
          loading={pending === 'merge'} disabled={blocked || !canMerge} onClick={() => run('merge')}>合并上游</Button> :
          <Button size="small" type="text" classNames={actionClasses} icon={<SyncOutlined />} aria-label="同步" title={syncTitle} loading={pending === 'sync'}
            disabled={blocked || !canPull} onClick={() => run('sync')}>同步</Button>}
        <Button size="small" type="text" classNames={actionClasses} icon={<ArrowUpOutlined />} aria-label="推送" title={pushTitle} loading={pending === 'push'}
          disabled={blocked || !canPush} onClick={() => run('push')}>推送</Button>
      </div>}
      {publish && !mergeHead && !state.conflicts && <Button size="small" type="text" classNames={actionClasses} block aria-label="发布分支" icon={<ArrowUpOutlined />} loading={pending === 'publish'}
        disabled={blocked || !sync} title={state.prefix ? '请在仓库根目录发布分支' :
          !state.head ? '请先提交更改' : '推送当前分支并设置上游'}
        onClick={() => run('publish', undefined, publish)}>发布分支到 {publish}</Button>}
    </div>
    {!state.conflicts && <div className="git-line git-commit">
      <Input size="small" value={summary} aria-label="提交说明" maxLength={500} disabled={busy}
        placeholder={mergeHead ? '默认合并说明' : '提交说明'} onChange={e => setSummary(e.target.value)}
        onPressEnter={e => {
          if (!(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing || e.repeat) return;
          e.preventDefault();
          e.stopPropagation();
          if (!blocked && !reason) void run('commit');
        }} />
      <Button size="small" type="primary" icon={<CheckOutlined />} loading={pending === 'commit'}
        title={reason || '提交全部已暂存的更改 (' + (/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+') + 'Enter)'}
        disabled={blocked || !!reason} onClick={() => run('commit')}>
        {mergeHead ? '提交合并' : '提交' + (staged.length ? ' ' + staged.length : '')}</Button>
    </div>}
    {(files.length > 8 || filter) && <Input size="small" prefix={<SearchOutlined />} allowClear
      placeholder="筛选文件" aria-label="筛选文件" value={filter}
      onChange={e => { setFilter(e.target.value); setCollapsed({}); }} />}
    <div className="changes-scroll git-files" role="region" aria-label="更改文件列表">
      {(state.outside || !branch || (mergeHead && state.prefix)) && <div className="remote-state">{reason}</div>}
      {visible.length ? visible.map(renderGroup) :
        <div className="history-empty">{filter ? '无匹配文件' : mergeHead ? '冲突已解决，请提交合并' : '没有未提交的更改'}</div>}
    </div>
    {conflict && <GitConflictEditor {...conflict} target={target} folder={folder} busy={busy} setBusy={setBusy}
      close={saved => { resolveFile(undefined); if (saved) { setFilter(''); refresh(true); } }} />}
    {branchDialog && <GitBranchDialog initial={branchDialog} target={target} folder={folder} expected={{ ...expected, files }}
      busy={busy} setBusy={setBusy} close={changed => { showBranches(undefined); if (changed) refresh(true); }}
      merge={revision => { showBranches(undefined); void run('merge', undefined, remote, revision); }} />}
    {diff && !historyOpen && <GitDiff state={state} folder={folder} target={target}
      file={diff} select={select} />}
  </div>;
}
