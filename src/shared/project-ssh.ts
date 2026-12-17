export interface SshTarget {
  host: string;
  port: number;
  username: string;
}

export interface ProjectSsh extends SshTarget {
  directory: string;
}

// 只接收一个明确的主机和用户名。密码、私钥与命令均不属于项目数据。
export function sshTarget(value: unknown): SshTarget | undefined {
  if (!value || typeof value !== 'object') return;
  const { host, port, username } = value as Partial<SshTarget>;
  if (typeof host !== 'string' || typeof username !== 'string' || typeof port !== 'number') return;
  const server = host.trim().replace(/^\[([0-9a-f:]+)\]$/i, '$1');
  const user = username.trim();
  if (!/^[\w.-]{1,253}$/.test(server) && !/^[a-f0-9:.]*:[a-f0-9:.]*:[a-f0-9:.]*$/i.test(server)) return;
  if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(user) || !Number.isInteger(port) || port < 1 || port > 65535) return;
  return { host: server, port, username: user };
}

export function projectSsh(value: unknown): ProjectSsh | undefined {
  const target = sshTarget(value);
  const dir = (value as Partial<ProjectSsh> | null)?.directory;
  if (!target || typeof dir !== 'string' || /[\r\n\0]/.test(dir)) return;
  const directory = dir.trim();
  if (directory && !/^(?:\/|~(?:\/|$))/.test(directory)) return;
  return { ...target, directory };
}

export function sshReference({ host, username, port, directory }: ProjectSsh) {
  const server = host.includes(':') ? '[' + host + ']' : host;
  return 'SSH（内置 Python · Paramiko，核对 known_hosts） ' + username + '@' + server + ':' + port +
    (directory ? '\n远程目录 ' + directory : '');
}

export const sshStatus = {
  connected: '登录验证通过，测试连接已关闭',
  invalid: '请检查主机、用户名和端口',
  unavailable: '内置 Python 或 Paramiko 不可用，请检查 Python 环境',
  unknown: '本机尚未信任此主机，请先核实主机指纹并配置 known_hosts',
  changed: '主机密钥与 known_hosts 不一致，已停止连接',
  auth: '登录失败，请检查用户名和本机 SSH 密钥或代理',
  timeout: '连接超时，请检查网络及端口',
  failed: '无法建立 SSH 连接，请检查地址、端口和 SSH 服务',
} as const;
export type SshStatus = keyof typeof sshStatus;
