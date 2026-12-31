import { lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import type { ChangeList, ProjectChange } from '../../../shared/project-files';
import { projectSsh, type ProjectSsh } from '../../../shared/project-ssh';
import { canonicalProjectRoot, withProjectSftp } from '../ssh/client';
import { isActiveUpload } from '../ssh/directory';
import { readSnapshot } from '../ssh/project-file';
import { ProjectFileError, textLimit } from './common';
import { excludedFolders } from './git-initialize';
import type { Store } from './version-store';

// 裸仓库没有工作区。将本机缓存目录用作规则根目录，只把路径交给 Git。
export async function cacheIgnores(store: Store, files: string[]) {
  if (!files.length) return new Set<string>();
  const result = await store.git(['--git-dir=.', '--work-tree=.', 'check-ignore', '--no-index', '-z', '--stdin'],
    Buffer.from(files.map(file => './' + file).join('\0') + '\0'));
  return new Set(result.toString().split('\0').filter(Boolean).map(file => file.replace(/^\.\//, '')));
}

// 只在用户查看更改或执行 Git 查询时遍历。新增文件只读取名称，已纳入版本的文件才读取正文。
export async function remoteChanges(store: Store, target: ProjectSsh): Promise<Omit<ChangeList, 'last'>> {
  const ssh = projectSsh(target);
  if (!ssh) throw new ProjectFileError('远端项目目录无效');
  const tracked = new Map<string, string>();
  if (store.head) {
    const rows = (await store.git(['ls-tree', '-rz', store.head])).toString().split('\0');
    for (const row of rows) {
      const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(row);
      if (match) tracked.set(match[2], match[1]);
    }
  }
  return withProjectSftp(ssh, async sftp => {
    const canonical = promisify(sftp.realpath.bind(sftp));
    const list = promisify(sftp.readdir.bind(sftp));
    const root = await canonicalProjectRoot(sftp, ssh.directory);
    const files: ProjectChange[] = [];
    const queue = [''];
    const filtered = await lstat(join(store.cwd, '.gitignore')).then(stat => stat.isFile(), error => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    const skip = new Set(filtered ? excludedFolders : ['.git', 'node_modules', '__pycache__', '.venv', '.cache']);
    let count = 0, bytes = 0, folders = 0;
    const finish = async (partial = true) => {
      const ignored = filtered ? await cacheIgnores(store, files.filter(f => f.status === 'A').map(f => f.relative)) : undefined;
      const visible = files.filter(f => f.status !== 'A' || !ignored?.has(f.relative));
      return { files: visible.slice(0, 2000), notice: partial || visible.length > 2000 ? '远端目录较大，仅显示已核对的更改' : undefined };
    };
    while (queue.length) {
      const folder = queue.shift()!;
      if (++folders > 180) return finish();
      const dir = posix.join(root, folder);
      if (folder && await canonical(dir) !== dir) throw new ProjectFileError('目录已变化，请刷新');
      for (const { filename, attrs } of await list(dir)) {
        if (!filename || filename === '.' || filename === '..' || /[\\/\0\r\n]/.test(filename)) continue;
        const relative = folder ? folder + '/' + filename : filename;
        if (!tracked.has(relative) && isActiveUpload(ssh, dir, filename)) continue;
        if (filename.toLowerCase() === '.git') continue;
        if (attrs.isDirectory() && skip.has(filename) && ![...tracked.keys()].some(k => k.startsWith(relative + '/'))) continue;
        if (++count > 5000) return finish();
        if (attrs.isDirectory()) { queue.push(relative); continue; }
        const oid = tracked.get(relative);
        if (!attrs.isFile()) {
          if (oid) throw new ProjectFileError('已记录文件的类型已变化，请核对 ' + relative);
          continue;
        }
        if (!oid) { files.push({ relative, status: 'A' }); continue; }
        tracked.delete(relative);
        bytes += attrs.size;
        if (bytes > 16 * textLimit || attrs.size > textLimit) return finish();
        const name = posix.join(root, relative);
        if (await canonical(name) !== name) throw new ProjectFileError('文件已变化，请刷新');
        const snapshot = await readSnapshot(sftp, name, textLimit);
        const hash = createHash(oid.length === 64 ? 'sha256' : 'sha1')
          .update('blob ' + snapshot.bytes.length + '\0').update(snapshot.bytes).digest('hex');
        if (hash !== oid) files.push({ relative, status: 'M', version: snapshot.version });
      }
    }
    // 只有整个目录树都成功读完，剩余项才可视为删除。
    for (const relative of tracked.keys()) files.push({ relative, status: 'D' });
    return finish(false);
  });
}
