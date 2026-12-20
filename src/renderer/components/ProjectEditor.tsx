import { useRef, useState } from 'react';
import { Button, Input, InputNumber, Modal, Segmented, Switch, Typography } from 'antd';
import { ApiOutlined, BranchesOutlined } from '@ant-design/icons';
import { isAbsoluteDirectory, projectSsh, sshStatus, sshTarget, type ProjectSsh, type SshStatus } from '@shared/project-ssh';
import type { Project } from '../hooks/useProjects';
import type { SshCredentials } from '@shared/project-ssh';
import { LocalPathInput } from './LocalPathInput';

export type ProjectDetails = Project;
type Props = {
  initial: ProjectDetails;
  onSave: (value: ProjectDetails, initGit: boolean) => Promise<boolean>;
  onCancel: () => void;
};

export function ProjectEditor({ initial, onSave, onCancel }: Props) {
  const [name, setName] = useState(initial.name);
  const [path, setPath] = useState(initial.path);
  const [isLocal, setIsLocal] = useState(initial.isLocal);
  const [initGit, setInitGit] = useState(false);
  const [remote, setRemote] = useState<ProjectSsh>(
    initial.ssh ?? { host: '', port: 22, username: '', directory: '' },
  );
  const [status, setStatus] = useState<SshStatus>();
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [method, setMethod] = useState<SshCredentials['type']>(initial.ssh?.authType ?? 'password');
  const [secret, setSecret] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState('');
  const [pendingHost, setPendingHost] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  const target = sshTarget(remote);
  const ssh = isLocal ? undefined : projectSsh(remote);
  const localValid = isAbsoluteDirectory(path.trim());
  const saved = remote.authId && remote.authType === method;
  const draft: SshCredentials | undefined = !secret ? undefined :
    method === 'password' ? { type: method, password: secret } : { type: method, privateKey: secret, passphrase };
  const ready = !!ssh && !!(saved || draft);
  const valid = !!name.trim() && (isLocal ? localValid : ready && !pendingHost && !testing &&
    status !== 'key' && status !== 'auth' && status !== 'changed');

  function clearSecret() {
    setSecret('');
    setPassphrase('');
    setFileName('');
  }

  function change(fields: Partial<ProjectSsh>) {
    revision.current++;
    setTesting(false);
    setStatus(undefined);
    setError('');
    setPendingHost('');
    if ('host' in fields || 'port' in fields || 'username' in fields) {
      fields.authId = fields.authType = undefined;
      if (!('username' in fields)) fields.fingerprint = undefined;
      clearSecret();
    }
    setRemote(old => ({ ...old, ...fields }));
  }

  async function test(fingerprint?: string) {
    if (!ssh || !ready || testing) return;
    if (fingerprint) change({ fingerprint });
    const version = ++revision.current;
    setTesting(true);
    setStatus(undefined);
    try {
      const result = await window.electronAPI.ssh.check(fingerprint ? { ...ssh, fingerprint } : ssh, draft);
      if (revision.current !== version) return;
      if (typeof result === 'string') setStatus(result);
      else setPendingHost(result.fingerprint);
    } catch {
      if (revision.current === version) setStatus('failed');
    } finally {
      if (revision.current === version) setTesting(false);
    }
  }

  async function save() {
    if (!valid || saving) return;
    setSaving(true);
    try {
      if (ssh && draft) {
        if (!ssh.fingerprint && !status) {
          const check = await window.electronAPI.ssh.check(ssh, draft);
          if (typeof check !== 'string') return setPendingHost(check.fingerprint);
          setStatus(check);
          if (check === 'key' || check === 'auth' || check === 'changed') return;
        }
        const result = await window.electronAPI.ssh.save(ssh, draft);
        if ('error' in result) return setError(result.error);
        Object.assign(ssh, result);
      }
      const ok = await onSave({ id: initial.id, name: name.trim(), isLocal, path: isLocal ? path.trim() : initial.path, ssh }, initGit);
      if (!ok && ssh && draft) void window.electronAPI.ssh.forget(ssh);
    } catch { setError('无法保存项目设置'); }
    finally { setSaving(false); }
  }

  return <Modal open centered title={initial.id ? '编辑项目' : '新建项目'} onCancel={() => { if (!saving) onCancel(); }}
    okText={initial.id ? '保存' : '创建'} cancelText="取消"
    okButtonProps={{ disabled: !valid }} confirmLoading={saving} onOk={save}>
    <div className="project-form" inert={saving}>
      <label>项目名称<Input autoFocus maxLength={60} placeholder="例如，季度报告" value={name}
        onChange={e => setName(e.target.value)} /></label>
      <div>
        <Typography.Text disabled={!isLocal}>本机目录</Typography.Text>
        <LocalPathInput directoryOnly disabled={!isLocal} value={path} onChange={setPath} />
        {isLocal && path.trim() && !localValid && <small role="alert">请填写本机绝对路径</small>}
      </div>
      <div className="project-option">
        <span><ApiOutlined /> 远端连接（SSH）</span>
        <Switch checked={!isLocal} aria-label="SSH 连接" onChange={next => { change({}); setIsLocal(!next); }} />
      </div>
      {!isLocal && <>
        <div className="project-ssh-host">
          <label>主机<Input value={remote.host} autoComplete="off" placeholder="主机名或 IP 地址" maxLength={253}
            onChange={e => change({ host: e.target.value })} /></label>
          <label>端口<InputNumber value={remote.port || null} min={1} max={65535} precision={0}
            aria-label="SSH 端口" onChange={port => change({ port: port ?? 0 })} /></label>
        </div>
        <div className="project-ssh-host">
          <label>用户名<Input autoComplete="off" value={remote.username} placeholder="远程用户名" maxLength={128}
            onChange={e => change({ username: e.target.value })} /></label>
          <div>登录方式<Segmented block value={method} options={[{ label: '密码', value: 'password' }, { label: '私钥', value: 'privateKey' }]}
            onChange={value => { change({}); clearSecret(); setMethod(value as typeof method); }} /></div>
        </div>
        {method === 'password' ? <Input.Password aria-label="SSH 密码" autoComplete="new-password"
          placeholder={saved ? '已保存密码，留空保留' : 'SSH 登录密码'} value={secret}
          onChange={event => { change({}); setSecret(event.target.value); }} /> :
          <div className="project-key">
            <input type="file" hidden ref={picker} onChange={async event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              change({});
              clearSecret();
              const id = revision.current;
              try {
                if (!file.size || file.size > 65536) throw new Error();
                const key = await file.text();
                if (id === revision.current) { setSecret(key); setFileName(file.name); }
              } catch { if (id === revision.current) setError('请选择 64 KB 以内的私钥文件'); }
            }} />
            <Button onClick={() => picker.current?.click()} title={fileName}>
              {fileName || (saved ? '更换已保存的私钥' : '选择私钥文件')}
            </Button>
            <Input.Password aria-label="私钥口令" disabled={!secret} autoComplete="new-password"
              placeholder="私钥口令（选填）" value={passphrase} onChange={e => { change({}); setPassphrase(e.target.value); }} />
          </div>}
        <label>远端目录<Input value={remote.directory} placeholder="留空使用 ~/"
          onChange={e => change({ directory: e.target.value })} /></label>
        {remote.host && remote.username && !target && <small role="alert">请分开填写主机、端口和用户名，不要输入密码或连接串。</small>}
        {target && !ssh && <small role="alert">远端目录请以 / 或 ~/ 开头。</small>}
        {pendingHost && <div className="project-fingerprint">首次连接，请核对主机指纹
          <code>{pendingHost}</code>
          <Button size="small" onClick={() => test(pendingHost)}>确认指纹并连接</Button>
        </div>}
        <div className="project-ssh-test">
          <Button disabled={!ready || !!pendingHost} loading={testing} onClick={() => test()}>测试连接</Button>
          <span role="status" data-ok={status === 'connected'} data-error={!!status && status !== 'connected'}>
            {testing ? '正在检查登录和目录访问…' : status ? sshStatus[status] : ''}
          </span>
        </div>
        {error && <small role="alert">{error}</small>}
      </>}
      {!initial.id && <div className="project-option">
        <span><BranchesOutlined /> 自动 Git 跟踪</span>
        <Switch checked={initGit} aria-label="自动 Git 跟踪" onChange={setInitGit} />
      </div>}
      {!isLocal && initGit && <small>优先使用远端仓库，无可用仓库时在本机建立版本缓存。</small>}
      <span>项目目录是默认交付位置。</span>
    </div>
  </Modal>;
}
