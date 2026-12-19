import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { App } from 'antd';
import type { ConversationListItem } from './useChat';

import { projectSsh, type ProjectSsh } from '@shared/project-ssh';

export type Project = { id: string; name: string; path: string; ssh?: ProjectSsh; ids: string[] };
const storageKey = 'delepi.workspace.projects.v1';

function readProjects(): Project[] | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    if (!Array.isArray(value) || !value.every(p => p && typeof p.id === 'string' &&
      typeof p.name === 'string' && typeof p.path === 'string' &&
      Array.isArray(p.ids) && p.ids.every((id: unknown) => typeof id === 'string'))) return null;
    if (value.some(p => p.ssh != null && (!projectSsh(p.ssh) || !/^[\w-]{1,128}$/.test(p.id)))) return null;
    return value.map(p => ({ ...p, ssh: projectSsh(p.ssh) }));
  } catch {
    return null;
  }
}

// 用会话 ID 记录项目归属，移动会话时保留原文件。
export function useProjects(conversationId: string | null) {
  const { message } = App.useApp();
  const [projects, setProjects] = useState(readProjects);
  const [filter, setFilter] = useState('');
  const owner = useMemo(() => new Map((projects ?? []).flatMap(p => p.ids.map(id => [id, p] as const))), [projects]);
  const lastViewed = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    if (conversationId) lastViewed.current.set(owner.get(conversationId)?.id ?? 'none', conversationId);
  }, [owner, conversationId]);

  // 归属可能含已删 ID，运行中的更新时间也可能先于列表重排。
  const conversationFor = useCallback((scope: string, history: readonly ConversationListItem[]) => {
    if (!scope) return conversationId;
    const previous = lastViewed.current.get(scope);
    let latest: string | null = null;
    let latestTime = 0;
    for (const { id, updatedAt, createdAt } of history) {
      if ((owner.get(id)?.id ?? 'none') !== scope) continue;
      if (id === previous) return id;
      const time = Date.parse(updatedAt || createdAt) || 0;
      if (!latest || time > latestTime) {
        latest = id;
        latestTime = time;
      }
    }
    return latest;
  }, [conversationId, owner]);

  // 同一来源的窗口串行读改写，锁内读取最新归属，避免同时创建对话时整表相互覆盖。
  const apply = useCallback((items: Project[] | null) => {
    setProjects(previous => {
      if (!items || !previous) return items;
      const byId = new Map(previous.map(p => [p.id, p]));
      return items.map(item => {
        const old = byId.get(item.id);
        // 只变更会话归属时保持目标引用，避免重连 SSH、重挂目录观察器。
        if (!old || JSON.stringify(old.ssh) !== JSON.stringify(item.ssh)) return item;
        if (old.name === item.name && old.path === item.path && old.ids.length === item.ids.length &&
          old.ids.every((id, i) => item.ids[i] === id)) return old;
        return { ...item, ssh: old.ssh };
      });
    });
    if (items) setFilter(id => !id || id === 'none' || items.some(p => p.id === id) ? id : '');
  }, []);
  useLayoutEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) apply(readProjects());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [apply]);

  const change = useCallback(<T,>(mutate: (items: Project[]) => T) => navigator.locks.request(storageKey, () => {
    const items = readProjects();
    if (!items) {
      message.error('项目数据读取失败，已保留原数据');
      return false as const;
    }
    return mutate(items);
  }), [message]);

  const save = useCallback((items: Project[]) => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(items));
      apply(items);
      return true;
    } catch {
      message.error('项目未能保存在本机');
      return false;
    }
  }, [message, apply]);

  const assign = useCallback((id: string, projectId: string) => change(items => {
    if (projectId && !items.some(p => p.id === projectId)) return;
    if (!projectId && !items.some(p => p.ids.includes(id))) return;
    return save(items.map(p => {
      const ids = p.ids.filter(item => item !== id);
      return { ...p, ids: p.id === projectId ? [...ids, id] : ids };
    }));
  }), [change, save]);
  const forget = useCallback((ids: string[]) => change(items => {
    const removed = new Set(ids);
    for (const id of removed) {
      try { localStorage.removeItem('delepi.execution.v1.' + id); } catch { /* 存储不可用 */ }
    }
    if (items.some(p => p.ids.some(id => removed.has(id)))) {
      save(items.map(p => ({ ...p, ids: p.ids.filter(id => !removed.has(id)) })));
    }
  }), [change, save]);

  const update = useCallback((id: string, name: string, path: string, ssh?: ProjectSsh) => change(items => {
    if (id && !items.some(p => p.id === id)) {
      message.warning('项目已被删除');
      return false;
    }
    if (items.some(p => p.id !== id && p.name === name)) {
      message.warning('已有同名项目');
      return false;
    }
    const target = id || crypto.randomUUID();
    const next = id ? items.map(p => p.id === id ? { ...p, name, path, ssh } : p)
      : [...items, { id: target, name, path, ssh, ids: [] }];
    if (!save(next)) return false;
    const previous = items.find(p => p.id === id)?.ssh;
    if (previous?.authId && previous.authId !== ssh?.authId) void window.electronAPI.ssh.forget(previous);
    return target;
  }), [change, message, save]);

  const remove = useCallback((id: string) => change(items => {
    const ssh = items.find(p => p.id === id)?.ssh;
    if (save(items.filter(p => p.id !== id))) {
      if (ssh?.authId) void window.electronAPI.ssh.forget(ssh);
      setFilter('');
    }
  }), [change, save]);

  return useMemo(() => ({ projects: projects ?? [], owner, conversationFor, filter, setFilter, assign, update, remove, forget, unavailable: projects === null }),
    [projects, owner, conversationFor, filter, assign, update, remove, forget]);
}
