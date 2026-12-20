import { useCallback, useEffect, useMemo, useState } from 'react';
import { App } from 'antd';
import { isAbsoluteDirectory, localTarget, targetKey, snapshotTarget, type ExecutionTarget } from '@shared/project-ssh';
import type { Project } from './useProjects';

const keyFor = (id: string) => 'delepi.execution.v1.' + id;

function readChoice(id: string) {
  try { return localStorage.getItem(keyFor(id)); }
  catch { return 'unavailable'; }
}

export function useExecutionTarget(id: string | null, project?: Project) {
  const { message } = App.useApp();
  const [choice, setChoice] = useState<{ key: string; value: string }>();
  const key = id ?? 'draft:' + (project?.id ?? '');
  useEffect(() => {
    if (!id) return;
    const sync = (event: StorageEvent) => {
      if (event.key === keyFor(id)) setChoice({ key: id, value: readChoice(id) ?? '' });
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [id]);
  const saved = useMemo(() => choice?.key === key ? choice.value : id ? readChoice(id) : null, [choice, key, id]);
  const remote = useMemo(() => project?.isLocal === false && project.ssh ? snapshotTarget({
    kind: 'ssh', projectId: project.id, ssh: project.ssh,
  }) : undefined, [project]);
  const local = useMemo(() => !project ? localTarget : isAbsoluteDirectory(project.path)
    ? snapshotTarget({ kind: 'local', projectId: project.id, projectDirectory: project.path }) : undefined, [project]);
  // 未选过环境时跟随项目。已保存的远端目标发生变化时仍须重选。
  const defaultTarget = project?.isLocal === false ? remote : local;
  const target = !saved ? defaultTarget : saved === 'local' ? local :
    remote && saved === targetKey(remote) ? remote : undefined;
  const select = useCallback((next: ExecutionTarget, conversationId = id) => {
    const value = targetKey(next);
    if (conversationId) {
      try { localStorage.setItem(keyFor(conversationId), value); }
      catch { message.warning('执行环境只在当前页面生效'); }
    }
    setChoice({ key: conversationId ?? key, value });
  }, [id, key, message]);
  return { draftKey: key, target, local, remote, select, stale: !!saved && !target, saved };
}
