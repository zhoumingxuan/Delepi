import { useRef, useState } from 'react';
import { Alert, Button, Flex, Form, Input, InputNumber, Modal, Segmented, Switch, Typography, Upload, type InputRef } from 'antd';
import { ApiOutlined, BranchesOutlined } from '@ant-design/icons';
import { isAbsoluteDirectory, projectSsh, sshStatus, sshTarget, type ProjectSsh, type SshStatus } from '@shared/project-ssh';
import type { Project } from '../hooks/useProjects';
import type { SshCredentials } from '@shared/project-ssh';
import { LocalPathInput } from './LocalPathInput';

export type ProjectDetails = Project;
type Props = {
  initial: ProjectDetails;
  focusDirectory?: 'local' | 'ssh';
  onSave: (value: ProjectDetails, initGit: boolean) => Promise<boolean>;
  onCancel: () => void;
};

export function ProjectEditor({ initial, focusDirectory, onSave, onCancel }: Props) {
  const directoryInput = useRef<InputRef>(null);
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
  const revision = useRef(0);
  const target = sshTarget(remote);
  const ssh = isLocal ? undefined : projectSsh(remote);
  const localEditable = isLocal || isAbsoluteDirectory(initial.path);
  const localValid = isAbsoluteDirectory(path.trim());
  const saved = remote.authId && remote.authType === method;
  const draft: SshCredentials | undefined = !secret ? undefined :
    method === 'password' ? { type: method, password: secret } : { type: method, privateKey: secret, passphrase: passphrase || undefined };
  const ready = !!ssh && !!(saved || draft);
  const valid = !!name.trim() && (!localEditable || localValid) && (isLocal || ready && !pendingHost && !testing &&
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
      // 新建项目可先选私钥再补全地址。已保存的凭据和登录密码不跨主机复用。
      if (initial.id || method === 'password') clearSecret();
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
      const ok = await onSave({ id: initial.id, name: name.trim(), isLocal, path: localEditable ? path.trim() : initial.path, ssh }, initGit);
      if (!ok && ssh && draft) void window.electronAPI.ssh.forget(ssh);
    } catch { setError('无法保存项目设置'); }
    finally { setSaving(false); }
  }

  async function selectKey(file: File) {
    change({});
    clearSecret();
    const id = revision.current;
    try {
      if (!file.size || file.size > 65536) throw new Error();
      const key = await file.text();
      if (id === revision.current) { setSecret(key); setFileName(file.name); }
    } catch { if (id === revision.current) setError('请选择 64 KB 以内的私钥文件'); }
  }

  const pathError = localEditable && !!path.trim() && !localValid;
  return <Modal open centered className="project-dialog" title={initial.id ? '编辑项目' : '新建项目'}
    afterOpenChange={open => { if (open) directoryInput.current?.focus({ cursor: 'all' }); }}
    onCancel={() => { if (!saving) onCancel(); }} okText={initial.id ? '保存' : '创建'} cancelText="取消"
    okButtonProps={{ disabled: !valid }} confirmLoading={saving} onOk={save}>
    <Form component="div" layout="vertical" className="project-form" disabled={saving} inert={saving}>
      <Form.Item label="项目名称" htmlFor="project-name">
        <Input id="project-name" autoFocus={!focusDirectory} maxLength={60} placeholder="例如，季度报告" value={name}
          onChange={e => setName(e.target.value)} />
      </Form.Item>
      <Form.Item label={<Typography.Text disabled={!localEditable}>本机目录</Typography.Text>} htmlFor="project-path"
        validateStatus={pathError ? 'error' : undefined} help={pathError ? '请填写本机绝对路径' : undefined}>
        <LocalPathInput id="project-path" inputRef={focusDirectory === 'local' ? directoryInput : undefined}
          directoryOnly disabled={!localEditable} value={path} onChange={setPath} />
      </Form.Item>
      <Flex className="project-option" justify="space-between" align="center">
        <Typography.Text><ApiOutlined /> 远端连接（SSH）</Typography.Text>
        <Switch checked={!isLocal} aria-label="SSH 连接" onChange={next => { change({}); setIsLocal(!next); }} />
      </Flex>
      {!isLocal && <>
        <div className="project-ssh-host">
          <Form.Item label="主机" htmlFor="ssh-host">
            <Input id="ssh-host" value={remote.host} autoComplete="off" placeholder="主机名或 IP 地址" maxLength={253}
              onChange={e => change({ host: e.target.value })} />
          </Form.Item>
          <Form.Item label="端口" htmlFor="ssh-port">
            <InputNumber id="ssh-port" value={remote.port || null} min={1} max={65535} precision={0}
              aria-label="SSH 端口" onChange={port => change({ port: port ?? 0 })} />
          </Form.Item>
          <Form.Item label="用户名" htmlFor="ssh-user">
            <Input id="ssh-user" autoComplete="off" value={remote.username} placeholder="远程用户名" maxLength={128}
              onChange={e => change({ username: e.target.value })} />
          </Form.Item>
          <Form.Item label="登录方式">
            <Segmented block aria-label="登录方式" value={method} options={[{ label: '密码', value: 'password' }, { label: '私钥', value: 'privateKey' }]}
              onChange={value => { change({}); clearSecret(); setMethod(value as typeof method); }} />
          </Form.Item>
        </div>
        {method === 'password' ? <Form.Item label="密码" htmlFor="ssh-password">
          <Input.Password id="ssh-password" aria-label="SSH 密码" autoComplete="new-password"
            placeholder={saved ? '已保存密码，留空保留' : 'SSH 登录密码'} value={secret}
            onChange={event => { change({}); setSecret(event.target.value); }} />
        </Form.Item> :
          <div className="project-key">
            <Form.Item label="私钥文件">
              <Upload showUploadList={false} beforeUpload={file => {
                // 私钥只在本机读取，不进入上传队列。
                void selectKey(file);
                return Upload.LIST_IGNORE;
              }}>
                <Button block title={fileName}>{fileName || (saved ? '更换已保存的私钥' : '选择私钥文件')}</Button>
              </Upload>
            </Form.Item>
            <Form.Item label="私钥口令" htmlFor="ssh-passphrase">
              <Input.Password id="ssh-passphrase" aria-label="私钥口令" disabled={!secret} autoComplete="new-password"
                placeholder="未加密私钥留空" value={passphrase} onChange={e => { change({}); setPassphrase(e.target.value); }} />
            </Form.Item>
          </div>}
        <Form.Item label="远端目录" htmlFor="ssh-directory" validateStatus={target && !ssh ? 'error' : undefined}
          help={target && !ssh ? '远端目录请以 / 或 ~/ 开头。' : undefined}>
          <Input id="ssh-directory" ref={focusDirectory === 'ssh' ? directoryInput : undefined} value={remote.directory} placeholder="留空使用 ~/"
            onChange={e => change({ directory: e.target.value })} />
        </Form.Item>
        {remote.host && remote.username && !target &&
          <Alert type="error" showIcon title="请分开填写主机、端口和用户名，不要输入密码或连接串。" />}
        {pendingHost && <Alert type="info" showIcon title="首次连接，请核对主机指纹" description={
          <Flex vertical gap="small" align="start">
            <Typography.Text code className="project-fingerprint">{pendingHost}</Typography.Text>
            <Button size="small" onClick={() => test(pendingHost)}>确认指纹并连接</Button>
          </Flex>
        } />}
        <Flex gap="small" align="center">
          <Button disabled={!ready || !!pendingHost} loading={testing} onClick={() => test()}>测试连接</Button>
          <Typography.Text role="status" type={!status ? 'secondary' : status === 'connected' ? 'success' : 'danger'}>
            {testing ? '正在检查登录和目录访问…' : status ? sshStatus[status] : ''}
          </Typography.Text>
        </Flex>
        {error && <Alert type="error" showIcon title={error} />}
      </>}
      {!initial.id && <Flex className="project-option" justify="space-between" align="center">
        <Typography.Text><BranchesOutlined /> 自动 Git 跟踪</Typography.Text>
        <Switch checked={initGit} aria-label="自动 Git 跟踪" onChange={setInitGit} />
      </Flex>}
      {initGit && <Typography.Text type="secondary">
        {isLocal ? '优先使用已有仓库，建仓前会请你确认目录。' : '优先使用远端仓库。无可用仓库时，确认后在本机建立版本缓存。'}
      </Typography.Text>}
      <Typography.Text type="secondary">项目目录是默认交付位置。{initial.id && '更改目录不会移动现有文件。'}</Typography.Text>
    </Form>
  </Modal>;
}
