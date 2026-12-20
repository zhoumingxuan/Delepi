import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { App } from 'antd';
import type { Project } from '@shared/projects';
export type { Project } from '@shared/projects';

const legacyKey = 'delepi.workspace.projects.v1';

async function loadWorkspace() {
  const legacy = localStorage.getItem(legacyKey);
  const result = await window.electronAPI.projects.load(legacy);
  if ('error' in result) return { error: legacy === null ? result.error : '项目迁移失败，原数据已保留。' };
  if (legacy !== null) {
    // 主进程提交后才清理。若清理失败，数据库内的迁移标记可阻止重复导入。
    try {
      if (localStorage.getItem(legacyKey) === legacy) localStorage.removeItem(legacyKey);
    } catch { /* 下次打开时重试清理 */ }
  }
  return result;
}

export function useProjects() {
  const { message } = App.useApp();
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setError] = useState('');
  const [revision, retry] = useState(0);
  const reload = useCallback(() => retry(n => n + 1), []);
  useLayoutEffect(() => {
    let closed = false;
    setLoading(true);
    setError('');
    void loadWorkspace().then(result => {
      if (closed) return;
      if ('error' in result) setError(result.error);
      else setProjects(result);
      setLoading(false);
    }, () => {
      if (closed) return;
      setError('无法读取项目配置。');
      setLoading(false);
    });
    return () => { closed = true; };
  }, [revision]);

  const byId = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects]);
  const commit = useCallback(async <T,>(operation: () => Promise<T | { error: string }>) => {
    try {
      const result = await operation();
      if (typeof result === 'object' && result && 'error' in result) {
        message.warning(String(result.error));
        return;
      }
      return result as T;
    } catch { message.error('项目更改未保存，请重试。'); }
  }, [message]);

  const assign = useCallback(async (id: string, projectId: string) => {
    if (!await commit(() => window.electronAPI.projects.assign(id, projectId))) return false;
    return true;
  }, [commit]);

  const forget = useCallback((ids: string[]) => {
    // 数据库已删除对应会话。这里只同步当前工作区和会话级环境偏好。
    for (const id of ids) {
      try { localStorage.removeItem('delepi.execution.v1.' + id); } catch { /* 存储不可用 */ }
    }
  }, []);

  const update = useCallback(async (value: Project) => {
    const project = await commit(() => window.electronAPI.projects.save(value));
    if (!project) return false;
    setProjects(items => !value.id ? [...items, project] : items.map(old => {
      if (old.id !== value.id) return old;
      // 只改项目名时不重连 SSH。
      return JSON.stringify(old.ssh) === JSON.stringify(project.ssh) ? { ...project, ssh: old.ssh } : project;
    }));
    return project.id;
  }, [commit]);

  const remove = useCallback(async (id: string) => {
    if (!await commit(() => window.electronAPI.projects.remove(id))) return;
    setProjects(items => items.filter(p => p.id !== id));
    return true;
  }, [commit]);

  return useMemo(() => ({ projects, byId, assign, update, remove, forget, loading, unavailable, reload }),
    [projects, byId, assign, update, remove, forget, loading, unavailable, reload]);
}
