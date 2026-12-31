import type { ProjectFiles, SearchRead } from '../../../shared/project-files';
import { PROJECT_REMOTE_TIMEOUT_MS, projectSsh, type ProjectSsh } from '../../../shared/project-ssh';
import { sameProjectSsh } from '../ssh/client';
import { readDirectory, resolveProjectPath, withProjectPath } from '../ssh/directory';
import { readSnapshot } from '../ssh/project-file';
import { fileOperation } from './common';
import { readTextPart } from './text';

type Reader = (job: SearchRead) => ReturnType<ProjectFiles['searchRead']>;
const disconnected = { error: '查找已停止或连接已断开', stopped: true };

// 一次查找只借用一个 SFTP 通道。复用根目录，逐项校验路径，避免跟随被替换的链接。
function start(id: string, target: ProjectSsh) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: NodeJS.Timeout;
  let ready!: (read: Reader) => void;
  const channel = new Promise<Reader>(resolve => { ready = resolve; });
  function close() {
    clearTimeout(timer);
    controller.abort();
  }
  void withProjectPath(target, '', '无法连接远端目录', async (sftp, root) => {
    signal.throwIfAborted();
    ready(async ({ file, directory, page, encoding }) => {
      const path = await resolveProjectPath(sftp, root, file.relative);
      signal.throwIfAborted();
      if (directory) return readDirectory(sftp, path, target);
      return readTextPart(file, page, encoding, async (_, range, limit) => {
        const { bytes, readOnly, stat } = await readSnapshot(sftp, path, limit!, range);
        return { bytes, readOnly, size: stat.size, modified: stat.mtime };
      });
    });
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  }, signal).then(error => {
    ready(async () => error || disconnected);
    close();
  });

  const read: Reader = async job => {
    if (signal.aborted) return disconnected;
    clearTimeout(timer);
    timer = setTimeout(close, PROJECT_REMOTE_TIMEOUT_MS);
    const run = await channel;
    if (signal.aborted) return disconnected;
    // 只保留在途请求的取消监听，避免按文件数积累回调。
    let stop!: () => void;
    const cancelled = new Promise<typeof disconnected>(resolve => {
      stop = () => resolve(disconnected);
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      return await Promise.race([cancelled, fileOperation('无法读取远端文件', () => run(job))]);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  };
  return { id, target, read, close };
}

export function projectSearchReads() {
  let active: ReturnType<typeof start> | undefined;
  const close = () => {
    active?.close();
    active = undefined;
  };
  const read: ProjectFiles['searchRead'] = async (id, request) => {
    if (!request) {
      if (active?.id === id) close();
      return;
    }
    const target = projectSsh(request.file.target);
    if (!target) return { error: '远端路径无效' };
    if (active?.id !== id) {
      close();
      active = start(id, target);
    }
    if (!sameProjectSsh(active.target, target)) return { error: '项目已变化，请重新查找' };
    return active.read(request);
  };
  return { read, close };
}
