import { useCallback, useEffect, useRef } from 'react';
import type { DirectoryListing, VersionSource } from '@shared/project-files';
import { remoteCheckInterval } from '../lib/directory-reader';
import type { RootAccess } from './useProjectRoot';

type Folder = {
  path: string;
  mtime?: number;
  update: (listing: DirectoryListing) => void;
  resume?: () => void;
  verified: () => void;
};

// 只登记当前展开的分支。折叠、手动刷新、切项目时旧请求自动失效。
export function useDirectoryRefresh(target: VersionSource['target'], access: RootAccess) {
  const folders = useRef(new Map<string, Folder>());
  const subscribe = useCallback((relative: string, folder: Folder) => {
    const active = folders.current;
    active.set(relative, folder);
    let timer: number | undefined;
    let loading = false;
    let dirty = false;
    async function load() {
      if (loading || !access.visible() || active.get(relative) !== folder) return;
      loading = true;
      dirty = false;
      try {
        const listing = await window.electronAPI.projectFiles.list({ kind: 'local', path: folder.path });
        if (active.get(relative) !== folder) return;
        if ('error' in listing) void access.check();
        else folder.update(listing);
      } catch { /* 自动刷新失败时保留上次结果 */ }
      finally {
        loading = false;
        if (dirty && active.get(relative) === folder) changed();
      }
    }
    function changed() {
      dirty = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(load, 250);
    }
    const stop = typeof target === 'string' ? window.electronAPI.projectFiles.watchDirectory?.(folder.path, changed) : undefined;
    folder.resume = () => { if (dirty || !stop) changed(); };
    return () => {
      active.delete(relative);
      stop?.();
      clearTimeout(timer);
    };
  }, [target, access]);

  useEffect(() => {
    if (access.problem || access.offline) return;
    let disposed = false;
    let running = false;
    let last = Date.now();
    const refresh = async () => {
      if (running || !access.visible() || !folders.current.size) return;
      if (typeof target === 'string') {
        for (const folder of folders.current.values()) folder.resume?.();
        return;
      }
      if (Date.now() - last < 1500) return;
      const open = new Map(folders.current);
      running = true;
      try {
        const updates = await window.electronAPI.projectFiles.refreshRemote(target,
          Array.from(open, ([relative, folder]) => ({ relative, mtime: folder.mtime })));
        if (disposed || !access.visible()) return;
        if ('error' in updates) return void access.check();
        // 仅确认仍为同一订阅且服务端已核对的目录。跳过失败的路径，避免把旧缓存延长一轮。
        for (const { relative, listing } of updates) {
          const folder = open.get(relative);
          if (!folder || folders.current.get(relative) !== folder) continue;
          if (!listing) folder.verified();
          else if ('entries' in listing) {
            folder.mtime = listing.mtime;
            folder.update(listing);
          }
        }
      } catch { /* 保持树的展开状态，下一轮再检查 */ }
      finally { running = false; last = Date.now(); }
    };
    const timer = typeof target === 'string' ? undefined : window.setInterval(refresh, remoteCheckInterval);
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) void refresh(); });
    if (access.panel.current) observer.observe(access.panel.current);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      disposed = true;
      observer.disconnect();
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [target, access]);
  return subscribe;
}
