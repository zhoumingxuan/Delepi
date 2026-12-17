import { opendir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { ProjectFiles } from '../../../shared/project-files';
import { projectSsh } from '../../../shared/project-ssh';
import { remotePath, SshError, withProjectSftp } from '../ssh/client';

// 仅打开并关闭目录句柄。即使项目有数万文件也无需扫描，检查不会创建目录或初始化 Git。
export const checkRoot: ProjectFiles['checkRoot'] = async target => {
  const local = typeof target === 'string';
  const label = local ? '本机项目目录' : '远端项目目录';
  try {
    if (local) {
      if (!isAbsolute(target)) return { error: '请设置本机项目目录' };
      await (await opendir(target)).close();
    } else {
      const ssh = projectSsh(target);
      if (!ssh) return { error: '请检查远端连接设置' };
      await withProjectSftp(ssh, async sftp => {
        const home = await promisify(sftp.realpath.bind(sftp))('.');
        const handle = await promisify(sftp.opendir.bind(sftp))(remotePath(home, ssh.directory));
        await promisify(sftp.close.bind(sftp))(handle);
      });
    }
    return null;
  } catch (error) {
    if (error instanceof SshError) return { error: error.message };
    const code = (error as { code?: string | number }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 2) return { error: label + '不存在或已移动' };
    if (code === 'EACCES' || code === 'EPERM' || code === 3) return { error: '没有权限访问' + label };
    return { error: '暂时无法访问' + label };
  }
};
