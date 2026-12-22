// 项目 SSH 和 Git 网络操作共用的单次等待上限。
export const PROJECT_REMOTE_TIMEOUT_MS = 3 * 60_000;

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  authId?: string;
  authType?: SshCredentials['type'];
  fingerprint?: string;
}

export type SshCredentials =
  | { type: 'password'; password: string }
  | { type: 'privateKey'; privateKey: string; passphrase?: string };
export type SshCheck = SshStatus | { fingerprint: string };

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
  const { authId, authType, fingerprint } = value as SshTarget;
  const result: SshTarget = { host: server, port, username: user };
  if (authId && /^[a-f0-9-]{36}$/.test(authId) && (authType === 'password' || authType === 'privateKey')) {
    result.authId = authId;
    result.authType = authType;
  }
  if (fingerprint && /^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) result.fingerprint = fingerprint;
  return result;
}

const remoteHome = '~/';

export function projectSsh(value: unknown): ProjectSsh | undefined {
  const target = sshTarget(value);
  const dir = (value as Partial<ProjectSsh> | null)?.directory;
  if (!target || typeof dir !== 'string' || /[\r\n\0]/.test(dir)) return;
  const directory = dir.trim();
  if (directory && !isAbsoluteDirectory(directory, true)) return;
  return { ...target, directory: directory || remoteHome };
}

export const sshStatus = {
  connected: '登录验证通过，远端目录可访问',
  directory: '已登录，请检查远端目录和访问权限',
  sftp: '已登录，无法打开 SFTP 服务',
  invalid: '请检查主机、用户名和端口',
  unknown: '请在项目设置中测试连接并核对主机指纹',
  changed: '主机指纹已变更，已停止连接',
  credentials: '请在项目设置中配置 SSH 密码或私钥',
  key: '私钥格式或口令不正确',
  auth: '登录失败，请检查用户名和密码或私钥',
  timeout: '连接超时，请检查网络及端口',
  failed: '无法建立 SSH 连接，请检查地址、端口和 SSH 服务',
} as const;
export type SshStatus = keyof typeof sshStatus;
export type ProjectSshState = 'connecting' | 'connected' | 'retrying' | 'blocked';
export type ProjectSshEvent = { projectId: string; state: ProjectSshState; reason?: SshStatus };


export type ExecutionTarget = { kind: 'local'; projectId?: string; projectDirectory?: string } | { kind: 'ssh'; projectId: string; ssh: ProjectSsh };
export const localTarget = { kind: 'local' } as const;

export function isAbsoluteDirectory(path: string, remote = false) {
  if (!path || /[\r\n\0]/.test(path)) return false;
  if (remote) return /^(?:\/|~(?:\/|$))/.test(path);
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(path);
}

export function projectDirectory(target?: ExecutionTarget) {
  return target?.kind === 'ssh' ? target.ssh.directory || remoteHome : target?.projectDirectory;
}

export function snapshotTarget(input: unknown): ExecutionTarget {
  if (input === undefined) return localTarget; // 兼容旧客户端与值守入口
  const obj = input as Partial<ExecutionTarget> | null;
  if (obj?.kind === 'local') {
    if (obj.projectDirectory === undefined) return localTarget;
    if (typeof obj.projectDirectory !== 'string' || !isAbsoluteDirectory(obj.projectDirectory)) {
      throw new Error('请填写本机项目目录的绝对路径');
    }
    const projectId = typeof obj.projectId === 'string' && /^[\w-]{1,128}$/.test(obj.projectId) ? obj.projectId : undefined;
    return Object.freeze({ kind: 'local', projectId, projectDirectory: obj.projectDirectory });
  }
  if (obj?.kind === 'ssh' && typeof obj.projectId === 'string' && /^[\w-]{1,128}$/.test(obj.projectId)) {
    const ssh = projectSsh(obj.ssh);
    if (ssh) return Object.freeze({ kind: 'ssh', projectId: obj.projectId, ssh: Object.freeze(ssh) });
  }
  throw new Error('执行环境不完整，请重新选择本机或 SSH 目标');
}

// 记住上次选择，远端目标变化时要求重选。
export function targetKey(target: ExecutionTarget = localTarget) {
  if (target.kind === 'local') return 'local';
  const { host, port, username, directory } = target.ssh;
  return JSON.stringify([target.projectId, host.toLowerCase(), port, username, directory.replace(/\/+$/, '') || (directory ? '/' : '')]);
}

export function targetLabel(scope = 'local') {
  if (scope === 'local') return '本地模式';
  try {
    const [,host,port,user,dir] = JSON.parse(scope);
    return '远端模式 · ' + user + '@' + host + ':' + port + (dir ? ' ' + dir : '');
  } catch { return '未识别的环境'; }
}

export function buildTargetEnvironmentBlock(target?: ExecutionTarget) {
  if (target?.kind !== 'ssh') return '';
  const { host, port, username } = target.ssh;
  return `
# 目标环境
\`\`\`
- 可用连接类型：SSH
- 主机：${host}
- 端口：${port}
- 用户名：${username}
\`\`\`
`;
}

export function buildProjectInfoBlock(target?: ExecutionTarget) {
  const directory = projectDirectory(target);
  if (!directory) return '';
  return `
# 项目信息
\`\`\`
- 项目ID：${target?.projectId ?? ''}
- 项目主目录：${directory}
\`\`\`
`;
}
