import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IPC_SSH } from '@shared/ipc-channels';
import type { Project } from '@shared/projects';
import type { ProjectSshEvent } from '@shared/project-ssh';
import type { VersionSource } from '@shared/project-files';

type Root = VersionSource['target'];
const checks = new Map<string, Promise<string>>();

// 浏览目录和本次发送的目标可能不同，同一目录的同时检查共用一次请求。
function inspect(root: Root) {
  const key = JSON.stringify(root);
  let task = checks.get(key);
  if (!task) {
    task = window.electronAPI.projectFiles.checkRoot(root)
      .then(result => result?.error ?? '', () => '暂时无法检查项目目录')
      .finally(() => checks.delete(key));
    checks.set(key, task);
  }
  return task;
}

export function useProjectRoot(root?: Root, remote?: Project) {
  const [issue, set] = useState<{ key: string; message: string }>();
  const [status, setStatus] = useState<ProjectSshEvent>();
  const connection = status?.projectId === remote?.id ? status : undefined;
  const offline = typeof root === 'object' && !!connection && connection.state !== 'connected';
  useLayoutEffect(() => {
    setStatus(undefined);
    if (!remote?.ssh) return;
    const unsubscribe = window.electronAPI.on(IPC_SSH.PROJECT_STATE, data => {
      const event = data as ProjectSshEvent;
      if (event.projectId !== remote.id) return;
      if (event.state === 'connected') {
        setStatus(event);
        set(prev => prev?.key === JSON.stringify(remote.ssh) ? undefined : prev);
      } else if (event.state === 'connecting') {
        setStatus(prev => prev ? event : undefined);
      } else setStatus(event);
    });
    window.electronAPI.ssh.selectProject(remote.id);
    return unsubscribe;
  }, [remote?.id, remote?.ssh]);
  const key = JSON.stringify(root);
  const current = useRef(key);
  current.current = key;
  const panel = useRef<HTMLElement>(null);
  const visible = useCallback(() => !document.hidden && !!panel.current?.checkVisibility({ visibilityProperty: true }), []);
  const check = useCallback(async (target = root) => {
    if (!target) return '';
    const message = await inspect(target);
    if (key && key === current.current && key === JSON.stringify(target)) {
      set(prev => message ? (prev?.key === key && prev.message === message ? prev : { key, message }) : undefined);
    }
    return message;
  }, [key, root]);
  const problem = !offline && issue?.key === key ? issue?.message : undefined;
  useEffect(() => { set(undefined); }, [key]);

  useEffect(() => {
    // 正常的远端目录由展开分支的增量刷新检查，失败时再单独探测根目录。
    if (!root || (typeof root !== 'string' && !problem)) return;
    const probe = () => { if (visible()) void check(); };
    window.addEventListener('focus', probe);
    document.addEventListener('visibilitychange', probe);
    // SSH 连接由主进程维护，这里只复查目录是否可访问。
    const timer = typeof root === 'string' ? window.setInterval(probe, 5000) : undefined;
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', probe);
      document.removeEventListener('visibilitychange', probe);
    };
  }, [root, check, visible, problem]);
  return useMemo(() => ({ root, panel, problem, visible, check, connection, offline }),
    [root, problem, visible, check, connection, offline]);
}
export type RootAccess = ReturnType<typeof useProjectRoot>;
