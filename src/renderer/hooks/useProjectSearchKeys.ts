import { useEffect } from 'react';

export function useProjectSearchKeys(canFindFiles: boolean, findFiles: (mode: 'find' | 'replace' | 'names') => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!canFindFiles || !(e.ctrlKey || e.metaKey) || e.defaultPrevented || e.repeat || e.isComposing || e.altKey ||
          (e.target instanceof Element && e.target.closest('.terminal-view,[role="dialog"]')) ||
          Array.from(document.querySelectorAll('[role="dialog"]')).some(el => el.checkVisibility())) return;
      const key = e.key.toLowerCase();
      const mode = e.shiftKey ? (key === 'f' ? 'find' : key === 'h' ? 'replace' : undefined) : key === 'p' ? 'names' : undefined;
      if (!mode) return;
      e.preventDefault();
      e.stopPropagation();
      void findFiles(mode);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [canFindFiles, findFiles]);
}
