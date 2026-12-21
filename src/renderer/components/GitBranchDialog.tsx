import { useEffect, useState } from 'react';
import { Alert, Button, Flex, Input, Modal, Radio, Segmented, Spin, Typography } from 'antd';
import { BranchesOutlined, CloudOutlined } from '@ant-design/icons';
import type { GitBranch, GitExpected, VersionSource } from '@shared/project-files';

export type BranchMode = 'merge' | 'switch' | 'create';
const modes = [
  { label: '切换分支', value: 'switch' }, { label: '新建分支', value: 'create' }, { label: '合并', value: 'merge' },
];
export function GitBranchDialog({ initial, target, folder, expected, close, merge, busy, setBusy }: {
  initial: BranchMode; target: VersionSource['target']; folder: string; expected: GitExpected;
  close: (refresh?: boolean) => void; merge: (revision: string) => void;
  busy: boolean; setBusy: (active: boolean) => void;
}) {
  const [mode, setMode] = useState(initial);
  const [value, setValue] = useState('');
  const [picked, setPicked] = useState<GitBranch>();
  const [branches, setBranches] = useState<GitBranch[]>();
  const [error, setError] = useState('');
  const { branch, root } = expected;
  const create = mode === 'create', merging = mode === 'merge';
  useEffect(() => {
    if (create || branches) return;
    let active = true;
    window.electronAPI.projectFiles.git({ target, folder, root, action: 'branches' }).then(result => {
      if (!active) return;
      if ('branches' in result) setBranches(result.branches);
      else setError('error' in result ? result.error : '未能读取分支');
    }, () => { if (active) setError('未能读取分支，请重新打开'); });
    return () => { active = false; };
  }, [target, folder, root, create, branches]);
  const search = (merging ? value.trim().replace(/^git\s+merge(?:\s+|$)/, '') : value).trim();
  const name = picked?.name ?? search;
  const query = search.toLowerCase();
  const options = (branches ?? []).filter(b => (b.remote || b.name !== branch) && b.name.toLowerCase().includes(query));
  const selected = picked ?? options.find(b => b.name === name);
  const invalid = !name || /^-|[\s\0]/.test(name) || name === branch || (!merging && !create && !selected);
  async function submit() {
    if (busy || invalid) return;
    if (merging) {
      const ambiguous = selected && options.filter(b => b.name === name).length > 1;
      merge(ambiguous ? (selected.remote ? 'refs/remotes/' : 'refs/heads/') + name : name);
      return;
    }
    setBusy(true);
    try {
      const result = await window.electronAPI.projectFiles.git({
        action: create ? 'createBranch' : 'switchBranch', name, expected, target, folder,
        remoteBranch: !create && selected?.remote, oid: create ? undefined : selected?.oid,
      });
      if ('done' in result) close(true);
      else setError('error' in result ? result.error : '操作未完成，请刷新后核对');
    } catch { setError('操作未完成，请检查仓库和连接'); }
    finally { setBusy(false); }
  }
  return <Modal open centered title={<span className="git-branch-title">当前分支 · {branch}</span>} onCancel={() => close()}
    mask={{ closable: !busy }} closable={!busy} keyboard={!busy} footer={<Flex justify="end" gap="small">
      <Button disabled={busy} onClick={() => close()}>取消</Button>
      <Button type="primary" loading={busy} disabled={!!invalid} onClick={submit}>
        {merging ? '合并' : create ? '新建并切换' : '切换'}</Button>
    </Flex>}>
    <Flex vertical gap="middle">
      <Segmented block options={modes} value={mode} disabled={busy}
        onChange={next => { setMode(next as BranchMode); setPicked(undefined); setValue(''); setError(''); }} />
      <Input key={mode} autoFocus allowClear value={value} disabled={busy}
        aria-label={create ? '新分支名' : merging ? '合并目标' : '切换目标'}
        placeholder={create ? '新分支名' : merging ? '分支名、标签或提交号' : '搜索本地或远程分支'}
        onChange={event => { setValue(event.target.value); setPicked(undefined); setError(''); }}
        onPressEnter={submit} />
      {!create && !branches && !error && <Spin size="small" />}
      {!create && !!options.length && <Radio.Group className="git-branch-list" value={selected} disabled={busy}
        onChange={event => { setPicked(event.target.value); setError(''); }}>
        {options.map(b => <Radio key={(b.remote ? 'remote:' : 'local:') + b.name} value={b}>
          <Flex align="center" gap="small">
            {b.remote ? <CloudOutlined title="远程分支" /> : <BranchesOutlined title="本地分支" />}
            <Typography.Text ellipsis title={b.name} style={{ flex: 1 }}>{b.name}</Typography.Text>
            <Typography.Text type="secondary">{b.oid.slice(0, 8)}</Typography.Text>
          </Flex>
        </Radio>)}
      </Radio.Group>}
      {!merging && !create && branches && !options.length && <Typography.Text type="secondary">无匹配分支</Typography.Text>}
      {merging && <Typography.Text type="secondary" className="git-branch-title">
        合并到 {branch}，不会推送。{!!expected.files?.length && '未提交的修改将在合并后恢复。'}
      </Typography.Text>}
      {!merging && !create && selected?.remote && <Typography.Text type="secondary">将创建并切换到对应的本地跟踪分支。</Typography.Text>}
      {error && <Alert type="error" showIcon title={error} />}
    </Flex>
  </Modal>;
}
