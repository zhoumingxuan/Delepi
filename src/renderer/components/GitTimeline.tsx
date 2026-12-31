import { useContext, useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Modal, Spin } from 'antd';
import { HistoryOutlined } from '@ant-design/icons';
import { EditingFiles } from '../lib/editing-files';
import type { GitCommit, VersionSource } from '@shared/project-files';

type Target = VersionSource['target'];

function repositoryLabel(target: Target, root: string) {
  return typeof target === 'string' ? '本机 · ' + root : target.username + '@' + target.host + ':' + target.port + ' · ' + root;
}

export async function confirmGitInit(target: Target, modal: ReturnType<typeof App.useApp>['modal']) {
  const request = { action: 'init', target, folder: '' } as const;
  const result = await window.electronAPI.projectFiles.git(request);
  if ('error' in result) throw new Error(result.error);
  if (!('initialization' in result)) return 'done' in result;
  const { root, keepIgnore, confirmation } = result.initialization;
  const remote = typeof target !== 'string';
  const proceed = await modal.confirm({
    title: remote ? '为这个远端目录建立本机缓存？' : '在这个目录建立 Git 仓库？',
    width: 500, centered: true, okText: remote ? '建立本机缓存' : '建立仓库', cancelText: '取消',
    focusable: { autoFocusButton: 'cancel' },
    content: <div className="git-review">
      <div className="git-path">{repositoryLabel(target, root)}</div>
      <div>{remote ? '只在本机保存版本，不改动服务器。扫描新文件时仅读取名称，提交或查看差异时读取内容。'
        : '将在此目录创建 .git，不会自动暂存或提交文件。'}</div>
      <div>{keepIgnore ? '保留已有 .gitignore，沿用其中的规则。'
        : (remote ? '本机缓存' : '项目目录') + '将创建 .gitignore，按文件名保留常用文本和源码，排除依赖、构建产物及常见密钥文件。'}</div>
    </div>,
  });
  if (!proceed) return false;
  const created = await window.electronAPI.projectFiles.git({ ...request, confirmation });
  if ('error' in created) throw new Error(created.error);
  return 'done' in created;
}

type Props = {
  target: Target; folder: string; cache: boolean; root: string; head: string; branch: string; restricted: boolean;
  busy: boolean; setBusy: (value: boolean) => void; refresh: (changed: boolean) => void;
};

export function GitTimeline({ target, folder, cache, root, head, branch, restricted, busy, setBusy, refresh }: Props) {
  const { message } = App.useApp();
  const editors = useContext(EditingFiles);
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [restoreTarget, setRestoreTarget] = useState<GitCommit>();
  const sequence = useRef(0);
  const location = { target, folder, cache, root, head };

  async function load(offset: number) {
    const id = ++sequence.current;
    setLoading(true);
    setError('');
    try {
      const result = await window.electronAPI.projectFiles.git({ ...location, action: 'timeline', offset });
      if (sequence.current !== id) return;
      if (!('commits' in result)) return setError('error' in result ? result.error : '无法读取提交');
      setCommits(previous => offset ? [...previous, ...result.commits] : result.commits);
      setMore(result.more);
    } catch {
      if (sequence.current === id) setError('无法读取提交，请检查连接后重试');
    } finally {
      if (sequence.current === id) setLoading(false);
    }
  }

  useEffect(() => {
    if (head) void load(0);
    return () => { sequence.current++; };
  }, []);

  async function restore(commit: GitCommit) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await window.electronAPI.projectFiles.git({
        ...location, action: 'restoreSnapshot', branch, revision: commit.id,
        openFiles: cache ? [] : editors.openPaths(target, folder),
      });
      if ('error' in result) message.error(result.error);
      else if ('done' in result) message.success(cache ? '已在本机缓存中新建还原记录' : '已还原到暂存区，请在更改中核对');
    } catch {
      message.error('未能确认还原结果，请刷新仓库后核对');
    } finally {
      setRestoreTarget(undefined);
      setBusy(false);
      refresh(!cache);
    }
  }

  const disabled = busy || loading;
  return <div className="git-timeline">
    <div className="git-history-label" title={repositoryLabel(target, root)}><HistoryOutlined />
      <span>{cache && typeof target !== 'string' ? target.username + '@' + target.host : branch || '分离的 HEAD'}{restricted && ' · 仅当前目录'}</span>
    </div>
    <div className="changes-scroll" aria-busy={loading}>
      {!head && <div className="history-empty">首次提交后会在这里显示记录</div>}
      {commits.map(commit => {
        const current = head === commit.id;
        const title = commit.message || '无提交说明';
        const date = new Date(commit.time);
        return <div className="git-record" key={commit.id} data-current={current}>
          <strong title={title}>{title}</strong>
          <div title={commit.author + ' · ' + date.toLocaleString()}>{commit.author} · {date.toLocaleDateString()}</div>
          <div><code title={commit.id}>{commit.id.slice(0, 8)}</code>
            {current ? <span>当前</span> : !restricted && (cache || branch) &&
              <Button type="link" size="small" disabled={disabled} aria-label={'还原到 ' + commit.id.slice(0, 8)}
                onClick={() => setRestoreTarget(commit)}>还原</Button>}
          </div>
        </div>;
      })}
      {error && <Alert type="warning" title={error} />}
      {loading ? <div className="history-empty"><Spin size="small" /></div> :
        (more || error) && <Button block size="small" type="text" disabled={disabled}
          onClick={() => load(commits.length)}>{error ? '重试' : '更早的提交'}</Button>}
    </div>
    {restoreTarget && <Modal open centered className="git-restore-dialog" title={cache ? '还原本机缓存？' : '还原到此版本？'}
      width={500} okText={cache ? '还原缓存' : '确认还原'} cancelText="取消" onOk={() => restore(restoreTarget)}
      confirmLoading={busy} cancelButtonProps={{ disabled: busy, autoFocus: true }} okButtonProps={{ danger: !cache }}
      closable={!busy} keyboard={!busy} onCancel={() => { if (!busy) setRestoreTarget(undefined); }}>
      <div className="git-review">
        <div className="git-path">{repositoryLabel(target, root)}</div>
        <strong title={restoreTarget.id}>{!cache && branch + ' · '}{restoreTarget.id.slice(0, 8)}　{restoreTarget.message}</strong>
        <div>{cache ? '在本机追加一条快照记录，服务器上的文件保持原样。'
          : '将工作区和暂存区还原到此版本，保留原有提交。'}</div>
      </div>
    </Modal>}
  </div>;
}
