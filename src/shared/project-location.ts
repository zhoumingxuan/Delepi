import type { ProjectPath, TreeRequest, VersionSource } from './project-files';

// 路径只在同一个文件系统内比较。事件不携带凭据、会话或文件内容。
export type FileLocation = { host: string; path: string };
export type FileChange = FileLocation & { action: TreeRequest['action'] | 'save' };

export function projectLocation(target: VersionSource['target'], relative = ''): FileLocation {
  if (typeof target !== 'string') {
    const host = JSON.stringify([target.username, target.host.toLowerCase(), target.port]);
    const root = target.directory.replace(/\/+$/, '');
    return { host, path: relative ? root + '/' + relative : root || '/' };
  }
  let path = target;
  if (/^file:/i.test(path)) {
    const url = new URL(path);
    path = (url.hostname ? '//' + url.hostname : '') + decodeURIComponent(url.pathname).replace(/^\/([A-Z]:)/i, '$1');
  }
  if (/^(?:[A-Z]:[\\/]|\\\\|\/\/)/i.test(path)) {
    path = path.replaceAll('\\', '/').toLowerCase();
    relative = relative.toLowerCase();
  }
  path = path.replace(/\/+$/, '');
  return { host: '', path: relative ? path + '/' + relative : path || '/' };
}

export function fileLocation(file: ProjectPath) {
  return file.kind === 'ssh' ? projectLocation(file.target, file.relative) : projectLocation(file.path);
}

export function treeChange(request: TreeRequest): FileChange {
  const { action, target, relative } = request;
  const created = action === 'newFolder' || action === 'newFile';
  const location = projectLocation(target, created ? (relative ? relative + '/' : '') + request.name : relative);
  return { ...location, action };
}

export function relativeTo(parent: FileLocation, child: FileLocation) {
  if (child.host !== parent.host) return;
  if (parent.path === child.path) return '';
  const prefix = parent.path === '/' ? '/' : parent.path + '/';
  if (child.path.startsWith(prefix)) return child.path.slice(prefix.length);
}
