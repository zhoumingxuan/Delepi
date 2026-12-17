import { useCallback, useMemo, useRef, useState } from 'react';
import { App } from 'antd';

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

// 只记录界面分组。没有项目的会话无需迁移，不复制标题、消息或文件。
export function useProjects() {
  const { message } = App.useApp();
  const [projects, setProjects] = useState(readProjects);
  const current = useRef(projects);
  const [filter, setFilter] = useState('');
  const save = useCallback((items: Project[]) => {
    if (!current.current) {
      message.error('项目数据读取失败，已保留原数据');
      return false;
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify(items));
      current.current = items;
      setProjects(items);
      return true;
    } catch {
      message.error('项目未能保存在本机');
      return false;
    }
  }, [message]);

  const assign = useCallback((id: string, projectId: string) => {
    const items = current.current;
    if (!items || (projectId && !items.some(p => p.id === projectId))) return;
    if (!projectId && !items.some(p => p.ids.includes(id))) return;
    save(items.map(p => {
      const ids = p.ids.filter(item => item !== id);
      return { ...p, ids: p.id === projectId ? [...ids, id] : ids };
    }));
  }, [save]);
  const forget = useCallback((ids: string[]) => {
    const removed = new Set(ids);
    for (const id of removed) {
      try { localStorage.removeItem('delepi.execution.v1.' + id); } catch { /* 存储不可用 */ }
    }
    const items = current.current;
    if (items?.some(p => p.ids.some(id => removed.has(id)))) {
      save(items.map(p => ({ ...p, ids: p.ids.filter(id => !removed.has(id)) })));
    }
  }, [save]);

  const update = useCallback((id: string, name: string, path: string, ssh?: ProjectSsh) => {
    const items = current.current ?? [];
    if (items.some(p => p.id !== id && p.name === name)) {
      message.warning('已有同名项目');
      return false;
    }
    const target = id || crypto.randomUUID();
    const next = id ? items.map(p => p.id === id ? { ...p, name, path, ssh } : p)
      : [...items, { id: target, name, path, ssh, ids: [] }];
    if (!save(next)) return false;
    setFilter(target);
    return true;
  }, [message, save]);

  const remove = useCallback((id: string) => {
    if (save((current.current ?? []).filter(p => p.id !== id))) setFilter('');
  }, [save]);

  return useMemo(() => ({ projects: projects ?? [], filter, setFilter, assign, update, remove, forget, unavailable: projects === null }),
    [projects, filter, assign, update, remove, forget]);
}
