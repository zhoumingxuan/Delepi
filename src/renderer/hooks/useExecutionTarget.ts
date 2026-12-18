import { useCallback, useMemo, useState } from 'react';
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
  const saved = useMemo(() => choice?.key === key ? choice.value : id ? readChoice(id) : null, [choice, key, id]);
  const remote = useMemo(() => project?.ssh ? snapshotTarget({
    kind: 'ssh', projectId: project.id, ssh: project.ssh,
  }) : undefined, [project]);
  const local = useMemo(() => !project ? localTarget : isAbsoluteDirectory(project.path)
    ? snapshotTarget({ kind: 'local', projectId: project.id, projectDirectory: project.path }) : undefined, [project]);
  // 目标变更、删除和移动均须重选。侧栏筛选不参与已有会话的路由。
  const target = saved === 'local' || (!saved && !remote) ? local :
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
