import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { sshStatus, sshTarget, type SshStatus } from '../../../shared/project-ssh';

// 只验证登录。连接参数从标准输入读取，不拼装用户代码，不建立远程命令通道。
const check = String.raw`
import json, os, socket, sys

def verify():
    import paramiko
    target = json.loads(sys.stdin.buffer.read())
    host, port = target['host'], target['port']
    with paramiko.SSHClient() as client:
        try:
            client.load_host_keys(os.path.expanduser('~/.ssh/known_hosts'))
        except (OSError, ValueError, paramiko.SSHException):
            return 'unknown'
        key = host if port == 22 else '[%s]:%d' % (host, port)
        if not client.get_host_keys().lookup(key):
            return 'unknown'
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
        try:
            client.connect(host, port=port, username=target['username'], timeout=6,
                           banner_timeout=6, auth_timeout=6, allow_agent=True, look_for_keys=True)
            return 'connected' if client.get_transport().is_authenticated() else 'auth'
        except paramiko.BadHostKeyException:
            return 'changed'
        except paramiko.AuthenticationException:
            return 'auth'
        except socket.timeout:
            return 'timeout'
        except paramiko.SSHException as exc:
            return 'auth' if 'No authentication methods' in str(exc) else 'failed'

try:
    print(verify())
except ImportError:
    print('unavailable')
except Exception:
    print('failed')
`;

export function checkProjectSsh(python: string, input: unknown): Promise<SshStatus> {
  const target = sshTarget(input);
  if (!target || (target.host.includes(':') && isIP(target.host) !== 6)) return Promise.resolve('invalid');
  if (!python) return Promise.resolve('unavailable');
  return new Promise(resolve => {
    const child = execFile(python, ['-I', '-B', '-c', check], {
      timeout: 15000, windowsHide: true, maxBuffer: 65536, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) return resolve(error.killed ? 'timeout' : 'unavailable');
      const result = stdout.trim();
      resolve(Object.hasOwn(sshStatus, result) ? result as SshStatus : 'failed');
    });
    child.stdin?.on('error', () => resolve('unavailable'));
    child.stdin?.end(JSON.stringify(target));
  });
}
