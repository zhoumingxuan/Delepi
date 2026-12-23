import type { DirectoryListing, VersionSource } from '@shared/project-files';

export const remoteCheckInterval = 12_000;
type Listing = Exclude<DirectoryListing, { error: string }>;

// 一个项目、一个目标一份。只保留近期访问过的远端目录，不缓存错误或本机快照。
export function createDirectoryReader(target: VersionSource['target']) {
  const cache = new Map<string, { data: Listing; time: number }>();
  const pending = new Map<string, { task: Promise<DirectoryListing>; dirty: boolean }>();
  const subscribers = new Map<string, (removedName?: string) => void>();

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

  function load(relative: string, path: string): Promise<DirectoryListing> {
    const saved = fresh(relative);
    if (saved) return Promise.resolve(saved);
    const active = pending.get(relative);
    if (active) return active.task;
    const task = window.electronAPI.projectFiles.list(typeof target === 'string'
      ? { kind: 'local', path } : { kind: 'ssh', target, relative })
      .then(data => {
        const current = pending.get(relative);
        if (current?.task !== task) return data;
        if (current.dirty) {
          pending.delete(relative);
          if (subscribers.has(relative)) return load(relative, path);
        } else {
          remember(relative, data);
        }
        return data;
      }).finally(() => {
        if (pending.get(relative)?.task === task) pending.delete(relative);
      });
    pending.set(relative, { task, dirty: false });
    return task;
  }

  // 新建只刷新所在目录，改名和删除同时淘汰旧路径下的快照。
  function invalidate(parent?: string, removed?: string, deletedName?: string) {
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
    subscribers.get(parent)?.(deletedName);
  }

  return {
    load, remember, invalidate, fresh,
    // 上传可能连续完成。同一目录正在读取时只登记一次补读，折叠后等下次展开。
    uploaded(relative: string) {
      const current = pending.get(relative);
      if (current) current.dirty = true;
      else invalidate(relative);
    },
    verified(relative: string) {
      const item = cache.get(relative);
      if (item) item.time = Date.now();
    },
    peek: (relative: string) => cache.get(relative)?.data,
    subscribe(relative: string, reload: (removedName?: string) => void) {
      subscribers.set(relative, reload);
      return () => { subscribers.delete(relative); };
    },
  };
}

export type DirectoryReader = ReturnType<typeof createDirectoryReader>;
