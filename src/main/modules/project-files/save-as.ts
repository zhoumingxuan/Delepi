import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { ProjectFiles } from '../../../shared/project-files';
import { withProjectPath } from '../ssh/directory';
import { fileOperation, ProjectFileError, validateRelative } from './common';

// 项目树只导出已保存的文件。先写本机同目录临时文件，传输失败时保留原有目标。
export function saveAs(choose: (name: string) => Promise<string | undefined>): ProjectFiles['saveAs'] {
  return ({ target, relative }) => fileOperation('另存为失败，请检查文件和保存位置', async () => {
    validateRelative(relative);
    const name = path.posix.basename(relative).replace(/[<>"?*|]/g, '_');
    const destination = await choose(name);
    if (!destination) return null;
    if (!path.isAbsolute(destination)) throw new ProjectFileError('请选择本机保存位置');
    const temp = path.join(path.dirname(destination), '.delepi-' + randomUUID() + '.tmp');
    let saved = false;
    try {
      if (typeof target === 'string') {
        if (!path.isAbsolute(target)) throw new ProjectFileError('项目目录无效');
        const source = path.join(await realpath(target), relative);
        if (path.relative(source, await realpath(source)) || !(await lstat(source)).isFile()) {
          throw new ProjectFileError('文件位置已变化，请刷新目录');
        }
        const output = path.join(await realpath(path.dirname(destination)), path.basename(destination));
        if (!path.relative(source, output)) throw new ProjectFileError('请选择其他位置或文件名');
        await copyFile(source, temp, constants.COPYFILE_EXCL);
      } else {
        const file = await open(temp, 'wx', 0o600);
        try {
          const result = await withProjectPath(target, relative, '另存为失败，请检查远端连接和本机保存位置',
            async (sftp, source) => {
              const stat = await promisify(sftp.lstat.bind(sftp))(source);
              if (!stat.isFile()) throw new ProjectFileError('仅支持另存普通文件');
              const output = file.createWriteStream();
              await pipeline(sftp.createReadStream(source), output);
              if (output.bytesWritten !== stat.size) throw new ProjectFileError('文件传输不完整，请重试');
              return { ok: true };
            });
          if ('error' in result) return result;
        } finally { await file.close(); }
      }
      await rename(temp, destination);
      saved = true;
      return { path: destination };
    } finally {
      if (!saved) await unlink(temp).catch(() => {});
    }
  });
}
