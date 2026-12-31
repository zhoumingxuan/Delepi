import type { DirectoryListing, ProjectPath, TextDocument, TextEncoding, VersionSource } from '@shared/project-files';

export type Root = VersionSource['target'];
export type SearchOptions = {
  query: string; names: boolean; exactCase: boolean; word: boolean; regex: boolean;
  include: string; exclude: string;
};
export type Hit = {
  from: number; line: number; before: string; value: string; after: string;
  page?: number; encoding?: TextEncoding; end?: number;
  groups?: (string | undefined)[];
};
export type ResultFile = {
  relative: string; version: string; readOnly?: string; hits: Hit[];
};
export type SearchUpdate = {
  files: ResultFile[]; scanned: number; skipped: number; failed: number; limited: boolean; done: boolean;
  error?: string;
};
export type ReadRequest = { id: number; directory: boolean; relative: string; page?: number; encoding?: TextEncoding };
export type ReadReply = { id: number; data: DirectoryListing | TextDocument };

export function location(root: Root, relative: string): ProjectPath {
  if (typeof root !== 'string') return { kind: 'ssh', target: root, relative };
  const sep = root.includes('\\') ? '\\' : '/';
  return { kind: 'local', path: relative ? root.replace(/[\\/]$/, '') + sep + relative.replaceAll('/', sep) : root };
}

// 正则模式允许引用捕获组。普通文本中的金额和美元符号按原样写入。
export function replacement(hit: Hit, text: string) {
  const groups = hit.groups;
  if (!groups) return text;
  return text.replace(/\$(\$|&|[1-9]\d?)/g, (raw, index) => {
    if (index === '$') return '$';
    if (index === '&') return hit.value;
    return +index > groups.length ? raw : groups[+index - 1] ?? '';
  });
}

export async function replaceFile(root: Root, file: ResultFile, text: string, blocked: () => boolean) {
  const path = location(root, file.relative);
  const api = window.electronAPI.projectFiles;
  const source = await api.readText(path);
  if ('error' in source) return source.error;
  if (source.readOnly) return source.readOnly;
  if (!file.version || source.version !== file.version) return '文件已变化，请重新查找';
  if (blocked()) return '存在未保存的修改或操作已取消';
  let cursor = 0;
  let next = '';
  for (const hit of file.hits) {
    const end = hit.from + hit.value.length;
    if (hit.from < cursor || source.text.slice(hit.from, end) !== hit.value) return '原文已变化';
    next += source.text.slice(cursor, hit.from) + replacement(hit, text);
    if (next.length > 16 * 1024 * 1024) return '替换后超过可编辑大小';
    cursor = end;
  }
  next += source.text.slice(cursor);
  if (next === source.text) return '内容没有变化';
  const saved = await api.saveText(path, { version: file.version, text: next, lineEndings: source.lineEndings });
  if ('error' in saved) return saved.error;
  window.dispatchEvent(new CustomEvent('delepi:project-replaced', { detail: path }));
}
