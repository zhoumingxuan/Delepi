import type { SFTPWrapper } from 'ssh2';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { projectSsh, type RemoteEntry, type RemoteListing } from '../../../shared/project-ssh';
import { remotePath, SshError, withProjectSftp } from './client';

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const validName = (name: string) => !!name && name !== '.' && name !== '..' && !/[/\0\r\n]/.test(name);

export class ProjectFileError extends Error {}

export async function withProjectPath<T>(
  input: unknown, relative: unknown, fallback: string,
  run: (sftp: SFTPWrapper, path: string) => Promise<T>,
): Promise<T | { error: string }> {
  const target = projectSsh(input);
  if (!target || typeof relative !== 'string' || (relative && !relative.split('/').every(validName))) {
    return { error: '远端路径无效' };
  }
  try {
    return await withProjectSftp(target, async sftp => {
      const realpath = promisify(sftp.realpath.bind(sftp));
      const root = remotePath(await realpath('.'), target.directory);
      const path = posix.join(root, relative);
      if (relative) {
        const base = await realpath(root);
        if (await realpath(path) !== posix.join(base, relative)) {
          throw new ProjectFileError('文件位置已变化，请刷新目录');
        }
      }
      return run(sftp, path);
    });
  } catch (error) {
    return { error: error instanceof SshError || error instanceof ProjectFileError ? error.message : fallback };
  }
}

// 目录树一次只读一层，不进入符号链接，不走模型工具的输出截断。
export function listProjectDirectory(input: unknown, relative: unknown): Promise<RemoteListing> {
  return withProjectPath(input, relative, '无法读取目录，请检查路径或权限', async (sftp, directory) => {
    const rows = await promisify(sftp.readdir.bind(sftp))(directory);
    const entries: RemoteEntry[] = [];
    for (const { filename: name, attrs } of rows) {
      if (!validName(name)) continue;
      entries.push({ name, type: attrs.isDirectory() ? 'directory' : attrs.isSymbolicLink() ? 'link' : 'file' });
    }
    entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory')
      || collator.compare(a.name, b.name));
    return { directory, entries };
  });
}
