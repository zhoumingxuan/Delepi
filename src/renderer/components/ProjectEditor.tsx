import { useRef, useState } from 'react';
import { Button, Input, InputNumber, Modal, Switch } from 'antd';
import { ApiOutlined } from '@ant-design/icons';
import { isAbsoluteDirectory, projectSsh, sshStatus, sshTarget, type ProjectSsh, type SshStatus } from '@shared/project-ssh';
import type { Project } from '../hooks/useProjects';
import { LocalPathInput } from './LocalPathInput';

export type ProjectDetails = Omit<Project, 'ids'>;
type Props = {
  initial: ProjectDetails;
  onSave: (value: ProjectDetails) => void;
  onCancel: () => void;
};

export function ProjectEditor({ initial, onSave, onCancel }: Props) {
  const [name, setName] = useState(initial.name);
  const [path, setPath] = useState(initial.path);
  const [enabled, setEnabled] = useState(!!initial.ssh);
  const [remote, setRemote] = useState<ProjectSsh>(initial.ssh
    ? { ...initial.ssh, directory: initial.ssh.directory || '~' }
    : { host: '', port: 22, username: '', directory: '' });
  const [status, setStatus] = useState<SshStatus>();
  const [testing, setTesting] = useState(false);
  const revision = useRef(0);
  const target = sshTarget(remote);
  const ssh = enabled ? projectSsh(remote) : undefined;
  const localValid = isAbsoluteDirectory(path.trim());
  const valid = !!name.trim() && (localValid || (enabled && !path.trim())) && (!enabled || !!ssh?.directory);

  function change(fields: Partial<ProjectSsh>) {
    revision.current++;
    setTesting(false);
    setStatus(undefined);
    setRemote(old => ({ ...old, ...fields }));
  }

  async function test() {
    if (!ssh || testing) return;
    const version = ++revision.current;
    setTesting(true);
    setStatus(undefined);
    try {
      const result = await window.electronAPI.ssh.check(ssh);
      if (revision.current === version) setStatus(result);
    } catch {
      if (revision.current === version) setStatus('failed');
    } finally {
      if (revision.current === version) setTesting(false);
    }
  }

  return <Modal open centered title={initial.id ? '编辑项目' : '新建项目'} onCancel={onCancel}
    okText={initial.id ? '保存' : '创建'} cancelText="取消"
    okButtonProps={{ disabled: !valid }} onOk={() => {
      if (valid) onSave({ id: initial.id, name: name.trim(), path: path.trim(), ssh });
    }}>
    <div className="project-form">
      <label>项目名称<Input autoFocus maxLength={60} placeholder="例如，季度报告" value={name}
        onChange={e => setName(e.target.value)} /></label>
      <div>本机目录{enabled ? '（仅使用远端时可留空）' : '（必填）'}<LocalPathInput directoryOnly value={path} onChange={setPath} />
        {path.trim() && !localValid && <small role="alert">请填写本机绝对路径</small>}
      </div>
      <div className="project-ssh-toggle">
        <span><ApiOutlined /> 远端连接（SSH）</span>
        <Switch checked={enabled} aria-label="SSH 连接" onChange={next => { change({}); setEnabled(next); }} />
      </div>
      {enabled && <>
        <div className="project-ssh-host">
          <label>主机<Input value={remote.host} autoComplete="off" placeholder="主机名或 IP 地址" maxLength={253}
            onChange={e => change({ host: e.target.value })} /></label>
          <label>端口<InputNumber value={remote.port || null} min={1} max={65535} precision={0}
            aria-label="SSH 端口" onChange={port => change({ port: port ?? 0 })} /></label>
        </div>
        <label>用户名<Input autoComplete="off" value={remote.username} placeholder="远程用户名" maxLength={128}
          onChange={e => change({ username: e.target.value })} /></label>
        <label>远程目录（必填）<Input value={remote.directory} placeholder="/home/dev/project"
          onChange={e => change({ directory: e.target.value })} /></label>
        {remote.host && remote.username && !target && <small role="alert">请分开填写主机、端口和用户名，不要输入密码或连接串。</small>}
        {target && !ssh && <small role="alert">远程目录请以 / 或 ~ 开头。</small>}
        <div className="project-ssh-test">
          <Button disabled={!ssh} loading={testing} onClick={test}>测试连接</Button>
          <span role="status" data-ok={status === 'connected'} data-error={!!status && status !== 'connected'}>
            {testing ? '正在检查登录和目录访问…' : status ? sshStatus[status] : '使用本机 SSH 密钥或代理'}
          </span>
        </div>
      </>}
      <span>项目目录是默认交付位置。手动保存的文件版本仅保留在本机。</span>
    </div>
  </Modal>;
}
