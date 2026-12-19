import { createContext } from 'react';
import { fileLocation, projectLocation, relativeTo, type FileLocation } from '@shared/project-location';
import type { VersionSource } from '@shared/project-files';
import type { WorkspaceFile } from './workspace-files';

// 目录行只订阅“该路径是否在编辑中”。输入、切换标签和分离窗口不会改变打开的文件集合。
export function createEditingFiles() {
  let files: WorkspaceFile[] = [];
  let locations: FileLocation[] = [];
  const listeners = new Set<() => void>();
  return {
    update(tabs: { file: WorkspaceFile }[]) {
      if (files.length === tabs.length && tabs.every((tab, i) => tab.file === files[i])) return;
      files = tabs.map(tab => tab.file);
      locations = files.filter(file => !file.uploaded).map(file =>
        fileLocation(file.remote ?? { kind: 'local', path: file.target }));
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    inUse(target: VersionSource['target'], relative: string, directory = false) {
      if (!locations.length) return false;
      const path = projectLocation(target, relative);
      return locations.some(item => {
        const child = relativeTo(path, item);
        return child === '' || (directory && child !== undefined);
      });
    },
  };
}

export const EditingFiles = createContext(createEditingFiles());
