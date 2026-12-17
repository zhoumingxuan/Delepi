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
export const officeLimit = 32 * textLimit;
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
