import { createHash } from 'node:crypto';

import type { DirectoryEntry } from '../../../shared/project-files';

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function compareEntries(a: DirectoryEntry, b: DirectoryEntry) {
  return Number(b.type === 'directory') - Number(a.type === 'directory') || collator.compare(a.name, b.name);
}

export class ProjectFileError extends Error {}

export function validateRelative(relative: string) {
  const parts = typeof relative === 'string' ? relative.split('/') : [];
  if (!parts.length || parts.length > 128 || parts.some(s =>
    !s || s === '.' || s === '..' || /^\.git[ .]*$/i.test(s) || /[:\\\0\r\n]/.test(s))) {
    throw new ProjectFileError('文件路径无效');
  }
}

export const textLimit = 1024 * 1024;
// 版本库扫描保留原预算。编辑器单独按文件的实际字节数决定是否分段读取。
export const editableTextLimit = 16 * 1024 * 1024;
export type ReadRange = (size: number) => { start: number; end: number };
export type WriteReplacement<T> = (write: (chunk: Buffer) => Promise<void>) => Promise<T>;
export { officeLimit } from '../../../shared/project-files';
export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const conflict = '原文件已更改，未覆盖。请先保留自己的修改，再重新打开。';

export function requireVersion(snapshot: { version: string; readOnly?: string }, version: string) {
  if (snapshot.version !== version) throw new ProjectFileError(conflict);
  if (snapshot.readOnly) throw new ProjectFileError(snapshot.readOnly);
}

export async function fileOperation<T>(fallback: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    return { error: error instanceof ProjectFileError ? error.message : fallback };
  }
}

// 只串行化同一路径的最终版本核验与替换。生成草稿、写临时文件和不同文件的保存仍可并行。
const commits = new Map<string, Promise<unknown>>();
export async function commitFile<T>(key: string, commit: () => Promise<T>): Promise<T> {
  const previous = commits.get(key);
  const next = (previous ?? Promise.resolve()).then(commit, commit);
  commits.set(key, next);
  try { return await next; }
  finally { if (commits.get(key) === next) commits.delete(key); }
}
