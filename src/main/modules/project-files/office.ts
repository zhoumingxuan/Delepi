import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import type { ProjectFiles, RemotePath } from '../../../shared/project-files';
import { withProjectPath } from '../ssh/directory';
import { readSnapshot, replaceSnapshot } from '../ssh/project-file';
import { fileOperation, officeLimit, ProjectFileError, requireVersion } from './common';
import { readLocal } from './local';

export const preview: ProjectFiles['preview'] = async file => {
  if (file?.kind !== 'ssh') return { error: '文件位置无效' };
  return withProjectPath(file.target, file.relative, '无法打开文件', async (sftp, name) => {
    const { bytes } = await readSnapshot(sftp, name, officeLimit);
    return { data: Uint8Array.from(bytes).buffer };
  });
};

function checkOffice(bytes: Buffer, extension: string) {
  const main = extension.toLowerCase() === '.docx' ? 'word/document.xml' : 'xl/workbook.xml';
  const parts = new Set<string>();
  try {
    // 只读 ZIP 目录，不在主进程展开文档内容。
    unzipSync(bytes, { filter(entry) {
      if (entry.originalSize > 0) parts.add(entry.name);
      return false;
    } });
  } catch {
    throw new ProjectFileError('文档不完整或已加密，请检查本机文件');
  }
  if (!parts.has('[Content_Types].xml') || !parts.has(main) || [...parts].some(name => /vbaProject\.bin$/i.test(name))) {
    throw new ProjectFileError('文件内容与所选文档格式不符');
  }
}

// 一个窗口只持有一份用户选定的副本。回写只接受该副本的编号。
export function officeCopies(choosePath: (name: string, extension: string) => Promise<string | undefined>,
  onSaved?: (file: RemotePath) => void) {
  let active: { id: string; path: string; file: RemotePath; version: string } | undefined;
  const createCopy: ProjectFiles['createCopy'] = async file => {
    if (file?.kind !== 'ssh' || typeof file.relative !== 'string' || !/\.(docx|xlsx)$/i.test(file.relative)) {
      return { error: '请选择 Word 文档或 Excel 工作簿' };
    }
    return fileOperation('无法保存本机副本，请选择新的文件名', async () => {
      const extension = path.posix.extname(file.relative);
      const title = path.posix.basename(file.relative, extension).replace(/[\\:*?"<>|]/g, '_');
      const local = await choosePath(title + '（副本）' + extension, extension.slice(1));
      if (!local) return null;
      if (!path.isAbsolute(local) || path.extname(local).toLowerCase() !== extension.toLowerCase()) {
        throw new ProjectFileError('请保留原文件格式');
      }
      const snapshot = await withProjectPath(file.target, file.relative, '无法读取远端文件',
        (sftp, name) => readSnapshot(sftp, name, officeLimit));
      if ('error' in snapshot) return snapshot;
      checkOffice(snapshot.bytes, extension);
      await writeFile(local, snapshot.bytes, { flag: 'wx', mode: 0o600 });
      const copy = { id: randomUUID(), path: local };
      active = { ...copy, file, version: snapshot.version };
      return copy;
    });
  };
  const saveCopy: ProjectFiles['saveCopy'] = async id => {
    const copy = active;
    if (!copy || copy.id !== id) return { error: '请重新选择本机副本' };
    return fileOperation('无法读取副本，请先在本机保存并关闭文件', async () => {
      const local = await readLocal(copy.path, officeLimit);
      checkOffice(local.bytes, path.extname(copy.path));
      const { file, version } = copy;
      const result = await withProjectPath(file.target, file.relative, '保存失败，请检查连接和写入权限',
        async (sftp, name) => {
          const original = await readSnapshot(sftp, name, officeLimit);
          requireVersion(original, version);
          return replaceSnapshot(sftp, name, original, local.bytes, officeLimit);
        });
      if ('version' in result) {
        copy.version = result.version;
        onSaved?.(file);
      }
      return result;
    });
  };
  return { createCopy, saveCopy };
}
