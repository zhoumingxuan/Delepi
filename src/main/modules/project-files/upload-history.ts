import { app, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { orderUploadHistory, uploadHistoryStates, type UploadHistoryChange, type UploadHistoryEntry } from '@shared/project-files';

// 两种传输共用历史文件，只保留展示字段，不存 SSH 连接和凭据。
function historyEntry(entry: UploadHistoryEntry): UploadHistoryEntry {
  const { id, projectId, projectName, directory, path, name, size, state, error, finishedAt } = entry;
  if (!id || ![id, projectId, projectName, directory, path, name].every(value => typeof value === 'string') ||
      !Number.isSafeInteger(size) || size < 0 || !Number.isFinite(finishedAt) ||
      !uploadHistoryStates.includes(state) || (error !== undefined && typeof error !== 'string')) {
    throw new Error('传输记录格式不正确');
  }
  const record: UploadHistoryEntry = { id, projectId, projectName, directory, path, name, size, state, finishedAt };
  if (entry.direction === 'download') {
    record.direction = 'download';
    if (typeof entry.sourceName === 'string') record.sourceName = entry.sourceName;
    if (entry.sizeKnown === false) record.sizeKnown = false;
  }
  return error === undefined ? record : { ...record, error };
}

async function readHistory(file: string): Promise<UploadHistoryEntry[]> {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(data)) throw new Error('传输记录格式不正确');
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function updateHistory({ clear, remove = [], put = [] }: UploadHistoryChange = {}) {
  const file = path.join(app.getPath('userData'), 'upload-history.json');
  const previous = clear === true ? [] : await readHistory(file);
  const byId = new Map<string, UploadHistoryEntry>();
  for (const entry of previous) {
    if (uploadHistoryStates.includes(entry.state)) byId.set(entry.id, historyEntry(entry));
  }
  for (const id of remove) byId.delete(id);
  for (const entry of put) byId.set(entry.id, historyEntry(entry));
  const records = orderUploadHistory([...byId.values()]);
  if (clear === true || remove.length || put.length || records.length !== previous.length) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(records), { flag: 'wx', mode: 0o600, flush: true });
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
  return records;
}

// 各窗口共享同一条队列，读取也等待此前的写入。单次失败只通知本次调用者。
let pending: Promise<void> = Promise.resolve();
export function uploadHistory(change?: UploadHistoryChange) {
  const result = pending.then(() => updateHistory(change));
  pending = result.then(() => {}, () => {});
  return result;
}

export async function revealDownload(id: string) {
  const file = (await uploadHistory()).find(row => row.id === id && row.direction === 'download' && row.state === 'done');
  if (!file || !path.isAbsolute(file.path) || !(await lstat(file.path).catch(() => undefined))?.isFile()) {
    return { error: '找不到下载的文件，可能已移动或删除' };
  }
  shell.showItemInFolder(file.path);
  return null;
}
