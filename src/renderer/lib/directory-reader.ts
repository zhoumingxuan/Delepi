import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import { projectLocation, relativeTo, type FileChange } from '@shared/project-location';
import type { DirectoryListing, VersionSource } from '@shared/project-files';

export const remoteCheckInterval = 12_000;
type Listing = Exclude<DirectoryListing, { error: string }>;

// 一个项目、一个目标一份。只保留近期访问过的远端目录，不缓存错误或本机快照。
export function createDirectoryReader(target: VersionSource['target']) {
  const root = projectLocation(target);
  const cache = new Map<string, { data: Listing; time: number }>();
  const pending = new Map<string, Promise<DirectoryListing>>();
  const subscribers = new Map<string, () => void>();

  function remember(relative: string, data: DirectoryListing) {
    if (typeof target === 'string' || 'error' in data) return;
    cache.delete(relative);
    cache.set(relative, { data, time: Date.now() });
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
  }

  function fresh(relative: string) {
    const saved = cache.get(relative);
    return saved && Date.now() - saved.time < remoteCheckInterval ? saved.data : undefined;
  }

  function load(relative: string, path: string) {
    const saved = fresh(relative);
    if (saved) return Promise.resolve(saved);
    const active = pending.get(relative);
    if (active) return active;
    const task = window.electronAPI.projectFiles.list(typeof target === 'string'
      ? { kind: 'local', path } : { kind: 'ssh', target, relative })
      .then(data => {
        if (pending.get(relative) === task) remember(relative, data);
        return data;
      }).finally(() => {
        if (pending.get(relative) === task) pending.delete(relative);
      });
    pending.set(relative, task);
    return task;
  }

  // 新建只刷新所在目录，改名和删除同时淘汰旧路径下的快照。
  function invalidate(parent?: string, removed?: string) {
    if (parent === undefined) {
      cache.clear();
      pending.clear();
      return;
    }
    cache.delete(parent);
    pending.delete(parent);
    if (removed) {
      for (const map of [cache, pending]) {
        for (const key of map.keys()) if (key === removed || key.startsWith(removed + '/')) map.delete(key);
      }
    }
    subscribers.get(parent)?.();
  }

  return {
    load, remember, invalidate, fresh,
    // 在历史页也要淘汰被修改的缓存。隐藏和折叠的分支没有订阅，不发目录请求。
    listen(changed: () => void) {
      return window.electronAPI?.on?.(IPC_PROJECT_FILES.CHANGED, payload => {
        const change = payload as FileChange;
        const relative = relativeTo(root, change);
        if (!relative) return;
        // 本机由文件系统通知，内容保存不会改变目录的条目。
        if (typeof target !== 'string' && change.action !== 'save') {
          const removed = change.action === 'delete' || change.action === 'rename';
          invalidate(relative.split('/').slice(0, -1).join('/'), removed ? relative : undefined);
        }
        changed();
      });
    },
    peek: (relative: string) => cache.get(relative)?.data,
    subscribe(relative: string, reload: () => void) {
      subscribers.set(relative, reload);
      return () => { subscribers.delete(relative); };
    },
  };
}

export type DirectoryReader = ReturnType<typeof createDirectoryReader>;
