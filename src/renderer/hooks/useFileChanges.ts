import { useEffect, useLayoutEffect, useRef } from 'react';
import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import { fileLocation, relativeTo, type FileChange } from '@shared/project-location';
import type { WorkspaceFile } from '../lib/workspace-files';

export function useFileChanges(file: WorkspaceFile, onChange: (action: 'save' | 'rename' | 'delete') => void) {
  const latest = useRef(onChange);
  useLayoutEffect(() => { latest.current = onChange; });
  useEffect(() => {
    if (file.uploaded) return;
    const here = fileLocation(file.remote ?? { kind: 'local', path: file.target });
    function replaced(event: Event) {
      const path = fileLocation((event as CustomEvent).detail);
      if (relativeTo(path, here) === '') latest.current('save');
    }
    window.addEventListener('delepi:project-replaced', replaced);
    const off = window.electronAPI?.on?.(IPC_PROJECT_FILES.CHANGED, payload => {
      const change = payload as FileChange;
      const relative = relativeTo(change, here);
      if (relative === undefined) return;
      if (change.action === 'save' && !relative) latest.current('save');
      if (change.action === 'rename' || change.action === 'delete') latest.current(change.action);
    });
    return () => {
      window.removeEventListener('delepi:project-replaced', replaced);
      off?.();
    };
  }, [file]);
}
