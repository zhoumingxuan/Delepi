import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.join(tmpdir(), 'delepi-smart-edit-v1');
const marker = '.delepi-owner';
const owned = new Set<string>();

async function remove(dir: string) {
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  owned.delete(dir);
}

// Skip live processes, links, unmarked directories and anything outside our private namespace.
export async function cleanAbandonedDrafts(base = root) {
  if (!(await lstat(base).catch(() => undefined))?.isDirectory()) return;
  for (const entry of await readdir(base, { withFileTypes: true })) {
    const match = /^([1-9]\d*)-([a-f0-9-]{36})$/.exec(entry.name);
    if (!match || !entry.isDirectory() || entry.isSymbolicLink()) continue;
    const dir = path.join(base, entry.name);
    try { process.kill(Number(match[1]), 0); continue; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    const identity = path.join(dir, marker);
    if (!(await lstat(identity).catch(() => undefined))?.isFile()) continue;
    if (await readFile(identity, 'utf8').catch(() => '') === entry.name) await remove(dir).catch(() => {});
  }
}

export async function withScratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw Error('智能编辑临时目录无效');
  const id = process.pid + '-' + randomUUID();
  const dir = path.join(root, id);
  await mkdir(dir, { mode: 0o700 });
  try {
    await writeFile(path.join(dir, marker), id, { flag: 'wx', mode: 0o600 });
    return await run(dir);
  } finally {
    try { await remove(dir); }
    catch {
      owned.add(dir);
      const retry = setTimeout(() => { if (owned.has(dir)) void remove(dir).catch(() => {}); }, 10000);
      retry.unref();
    }
  }
}

export function withDraftFile<T>(lines: string[], run: (file: string, dir: string) => Promise<T>) {
  return withScratch(async dir => {
    const file = path.join(dir, 'draft.txt');
    await writeFile(file, lines.join('\n'), { mode: 0o600, flag: 'wx' });
    return run(file, dir);
  });
}
