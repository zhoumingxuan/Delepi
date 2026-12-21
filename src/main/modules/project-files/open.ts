import { openFileLimit, type ProjectFiles, type ReadPath } from '../../../shared/project-files';
import { withProjectPath } from '../ssh/directory';
import { readSnapshot } from '../ssh/project-file';
import { fileOperation, ProjectFileError, type ReadRange } from './common';
import { readLocal } from './local';

// 两端统一使用左闭右开字节范围。附件沿用会话目录校验，不把存储键当成本机绝对路径。
export function readPart(file: ReadPath, range: ReadRange, limit = openFileLimit) {
  const error = '无法打开文件，请检查位置和读取权限';
  if (file?.kind === 'ssh') return withProjectPath(file.target, file.relative, error, async (sftp, path) => {
    const { bytes, readOnly, stat } = await readSnapshot(sftp, path, limit, range);
    return { bytes, readOnly, size: stat.size, modified: stat.mtime };
  });
  return fileOperation(error, async () => {
    let path: string;
    if (file?.kind === 'upload') {
      const storage = await import('../../utils/storage-paths');
      const { storageKey, conversationId } = file;
      if (!conversationId || !storage.isConversationUploadStorageKey(conversationId, storageKey)) {
        throw new ProjectFileError('附件不属于当前对话');
      }
      path = storage.resolveStoragePath(storageKey);
      if (!storage.isPathInsideDir(storage.resolveConversationUploadDir(conversationId), path)) {
        throw new ProjectFileError('附件路径无效');
      }
    } else if (file?.kind === 'local') path = file.path;
    else throw new ProjectFileError('文件位置无效');
    const { bytes, readOnly, stat } = await readLocal(path, limit, range);
    return { bytes, readOnly: file.kind === 'upload' ? '只读附件' : readOnly, size: stat.size, modified: stat.mtimeMs };
  });
}

// 不通过单条 IPC 传整个大型文档，原生媒体播放器只需先确认文件大小。
export const preview: ProjectFiles['preview'] = async (file, offset = 0) => {
  const result = await readPart(file, size => {
    if (offset === 'size') return { start: 0, end: 0 };
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw new ProjectFileError('文件位置无效');
    return { start: offset, end: Math.min(size, offset + 4 * 1024 * 1024) };
  });
  if ('error' in result) return result;
  const { bytes, size, modified } = result;
  return { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, size, modified };
};
