import { orderUploadHistory } from '@shared/project-files';
import type { TransferInfo, UploadFileVersion, UploadHistoryEntry, UploadHistoryChange, UploadSource } from '@shared/project-files';
import type { ProjectSsh } from '@shared/project-ssh';

type Destination = {
  projectId: string; projectName: string; target: ProjectSsh; relative: string;
};
type State = 'waiting' | 'sending' | 'cancelling' | UploadHistoryEntry['state'];
type Choice = 'overwrite' | 'keepBoth' | 'cancel';
type Conflict = {
  file: UploadItem; existing?: UploadFileVersion; occupied: boolean;
};
type Confirmation = Conflict & {
  remaining: number;
  answer: (choice: Choice, all?: boolean) => void;
};
export type UploadItem = Destination & UploadSource & TransferInfo & {
  id: string; state: State; sent: number; speed: number; error?: string; keepBoth?: boolean;
  overwrite?: UploadFileVersion; finishedAt?: number;
};

export const pending = (item: UploadItem) => ['waiting', 'sending', 'cancelling'].includes(item.state);
export const uploadDirectory = (item: UploadItem) => (item.target.directory || '~').replace(/\/$/, '') + '/' + item.relative;

function applyHistory(rows: UploadHistoryEntry[], { put = [], remove, clear }: UploadHistoryChange) {
  if (clear) return [];
  return orderUploadHistory(remove ? rows.filter(row => !remove.includes(row.id)) : [...rows, ...put]);
}

// 工作区内共用一个串行队列。切换项目、收起面板或分离窗口不改变传输路径。
class ProjectTransferQueue {
  private items: UploadItem[] = [];
  private active = false;
  private preparing = Promise.resolve();
  private question?: Confirmation;
  confirmation = () => this.question;
  private listeners = new Set<() => void>();
  private openListeners = new Set<(visible: boolean) => void>();
  private previous?: UploadHistoryEntry[];
  private changesDuringRead?: UploadHistoryChange[];
  private problem = '';
  history = () => this.previous;
  historyError = () => this.problem;
  busy = () => this.items.some(pending);
  busyFor = (projectId: string) => this.items.some(item => item.projectId === projectId && pending(item));
  private completed = new Set<(destination: Destination) => void>();
  private downloaded = new Set<(file: UploadItem) => void>();
  snapshot = () => this.items;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  onOpen = (listener: (visible: boolean) => void) => {
    this.openListeners.add(listener);
    return () => { this.openListeners.delete(listener); };
  };
  onComplete = (listener: (destination: Destination) => void) => {
    this.completed.add(listener);
    return () => { this.completed.delete(listener); };
  };
  onDownloaded = (listener: (file: UploadItem) => void) => {
    this.downloaded.add(listener);
    return () => { this.downloaded.delete(listener); };
  };
  show = () => {
    if (!this.previous || !this.busy()) void this.loadHistory();
    this.openListeners.forEach(listener => listener(true));
  };
  private notify() {
    this.listeners.forEach(listener => listener());
  }
  private async loadHistory() {
    if (this.changesDuringRead) return;
    const changes: UploadHistoryChange[] = [];
    this.changesDuringRead = changes;
    this.problem = '';
    try {
      const records = await window.electronAPI.projectFiles.uploadHistory();
      // 首次读取时传输仍可继续，把期间完成、移除或清空的操作按原顺序合入。
      this.previous = changes.reduce(applyHistory, records);
    } catch {
      this.previous ??= [];
      this.problem = '无法读取传输记录';
    } finally {
      this.changesDuringRead = undefined;
      this.notify();
    }
  }
  private save(change: UploadHistoryChange) {
    this.changesDuringRead?.push(change);
    this.previous = applyHistory(this.previous ?? [], change);
    void window.electronAPI.projectFiles.uploadHistory(change).catch(() => {
      this.problem = '传输记录未保存';
      this.notify();
    });
  }
  private record(item: UploadItem, state: UploadHistoryEntry['state']): UploadHistoryEntry {
    const { id, projectId, projectName, path, name, size } = item;
    const error = state === 'failed' ? item.error : undefined;
    return { id, projectId, projectName, directory: uploadDirectory(item), path, name, size, state, error, finishedAt: Date.now(),
      ...(item.direction === 'download' && { direction: 'download', sourceName: item.sourceName, sizeKnown: item.sizeKnown }) };
  }
  private update(items: UploadItem[]) {
    const ended = this.busy() && !items.some(pending);
    this.items = items;
    if (ended) this.openListeners.forEach(listener => listener(false));
    this.notify();
  }
  private change(id: string, fields: Partial<UploadItem>) {
    const index = this.items.findIndex(item => item.id === id);
    if (index < 0) return;
    const items = this.items.slice();
    const item = { ...items[index], ...fields };
    const { state } = fields;
    if (state === 'done' || state === 'failed' || state === 'cancelled') {
      const entry = this.record(item, state);
      // 两个方向均使用本机完成时间，远端 mtime 只用于覆盖校验。
      item.finishedAt = entry.finishedAt;
      item.overwrite = undefined;
      this.save({ put: [entry] });
    }
    items[index] = item;
    this.update(items);
    return item;
  }
  async add(destination: Destination, paths?: string[], retry?: UploadItem) {
    const files = await window.electronAPI.projectFiles.selectUploadFiles(paths);
    if ('error' in files) throw new Error(files.error);
    if (!files.length) return;
    // 同一时刻只处理一批选择。确认期间不占用 SSH，也不阻塞已有传输。
    const job = this.preparing.then(() => this.prepare(destination, files, retry));
    this.preparing = job.catch(() => {});
    return job;
  }
  async download(source: Destination, retry?: UploadItem) {
    if (retry && !this.items.includes(retry)) return;
    const { projectId, target, relative } = source;
    const id = crypto.randomUUID();
    const api = window.electronAPI.projectFiles;
    const selected = await api.selectDownload({ id, projectId, target, relative });
    if (!selected) return;
    if ('error' in selected) throw new Error(selected.error);
    if (retry && !this.items.includes(retry)) {
      await api.cancelUpload(id);
      return;
    }
    const split = relative.lastIndexOf('/');
    this.enqueue([{
      ...source, ...selected, id, direction: 'download', sourceName: relative.slice(split + 1),
      relative: split < 0 ? '' : relative.slice(0, split),
      state: 'waiting', size: 0, sizeKnown: false, sent: 0, speed: 0,
    }], retry);
  }
  private ask(conflict: Conflict, remaining: number) {
    return new Promise<{ choice: Choice; all: boolean }>(resolve => {
      const answer = (choice: Choice, all = false) => {
        if (this.question?.answer !== answer || (choice === 'overwrite' && !conflict.existing)) return;
        this.question = undefined;
        this.notify();
        resolve({ choice, all });
      };
      this.question = { ...conflict, remaining, answer };
      this.notify();
    });
  }
  private async prepare(destination: Destination, files: UploadSource[], retry?: UploadItem) {
    if (retry && !this.items.includes(retry)) return;
    const { projectId, target, relative } = destination;
    const reserved = new Set(this.items.filter(item => item.direction !== 'download' && pending(item) && item.projectId === projectId &&
      item.relative === relative).map(item => item.name));
    const names = [...new Set(files.map(file => file.name))].filter(name => !reserved.has(name));
    const result = names.length ? await window.electronAPI.projectFiles.checkUploads({ projectId, target, relative, names }) : [];
    if ('error' in result) throw new Error(result.error);
    const remote = new Map(result.map(entry => [entry.name, entry]));
    const added: UploadItem[] = files.map(file => ({
      ...destination, ...file, id: crypto.randomUUID(), state: 'waiting', sent: 0, speed: 0,
    }));
    const conflicts: Conflict[] = [];
    for (const file of added) {
      const occupied = reserved.has(file.name);
      reserved.add(file.name);
      if (occupied || remote.has(file.name)) {
        conflicts.push({ file, occupied, existing: occupied ? undefined : remote.get(file.name)?.existing });
      }
    }
    const counts = { file: 0, other: 0 };
    for (const conflict of conflicts) counts[conflict.existing ? 'file' : 'other']++;
    const choices: Partial<Record<keyof typeof counts, Choice>> = {};
    for (const conflict of conflicts) {
      const kind = conflict.existing ? 'file' : 'other';
      let choice = choices[kind];
      if (!choice) {
        const answer = await this.ask(conflict, --counts[kind]);
        choice = answer.choice;
        if (answer.all) choices[kind] = choice;
      }
      if (choice === 'cancel') return;
      if (choice === 'overwrite') conflict.file.overwrite = conflict.existing;
      else conflict.file.keepBoth = true;
    }
    if (retry && !this.items.includes(retry)) return;
    this.enqueue(added, retry);
  }
  private enqueue(added: UploadItem[], retry?: UploadItem) {
    const current = this.busy() ? this.items : this.items.filter(item => item.state === 'failed');
    this.update([...current.filter(item => item !== retry), ...added]);
    this.show();
    void this.run();
  }
  // 主进程已中止该项目的传输并释放下载路径。队列只需结清等待项，保留历史记录。
  projectRemoved(projectId: string) {
    if (this.question?.file.projectId === projectId) this.question.answer('cancel');
    const put: UploadHistoryEntry[] = [];
    const remaining = this.items.filter(item => {
      if (item.projectId !== projectId) return true;
      if (item.state === 'waiting') put.push(this.record(item, 'cancelled'));
      return item.state === 'sending' || item.state === 'cancelling';
    });
    if (put.length) this.save({ put });
    if (remaining.length !== this.items.length) this.update(remaining);
  }
  clear = () => {
    this.save({ clear: true });
    this.update(this.items.filter(pending));
  };
  remove = (id: string) => {
    if (!this.previous?.some(item => item.id === id)) return;
    this.save({ remove: [id] });
    this.update(this.items.filter(item => item.id !== id));
  };
  async retry(item: UploadItem) {
    if (item.state !== 'failed' && item.state !== 'cancelled') return;
    const { projectId, projectName, target, relative } = item;
    if (item.direction === 'download') {
      const source = [relative, item.sourceName].filter(Boolean).join('/');
      return this.download({ projectId, projectName, target, relative: source }, item);
    }
    await this.add({ projectId, projectName, target, relative }, [item.path], item);
  }
  async cancel({ id }: UploadItem) {
    const item = this.items.find(entry => entry.id === id);
    if (!item) return;
    if (item.state === 'waiting') {
      this.change(id, { state: 'cancelled' });
      if (item.direction === 'download') await window.electronAPI.projectFiles.cancelUpload(id);
      return;
    }
    if (item.state !== 'sending') return;
    this.change(item.id, { state: 'cancelling' });
    try { await window.electronAPI.projectFiles.cancelUpload(item.id); }
    catch {
      if (this.items.some(entry => entry.id === id && entry.state === 'cancelling')) {
        this.change(id, { state: 'sending' });
        throw new Error('取消失败，请重试');
      }
    }
  }
  private async run() {
    if (this.active) return;
    this.active = true;
    try {
      for (;;) {
        const item = this.items.find(entry => entry.state === 'waiting');
        if (!item) return;
        await this.send(item);
      }
    } finally { this.active = false; }
  }
  private async send(item: UploadItem) {
    const { id, target, relative, projectId, path, keepBoth, overwrite } = item;
    const download = item.direction === 'download';
    const api = window.electronAPI.projectFiles;
    let tick = performance.now(), previous = 0, speed = 0;
    this.change(id, { state: 'sending' });
    const unsubscribe = api.onUploadProgress(progress => {
      if (progress.id !== id) return;
      const now = performance.now();
      if (!progress.sent) tick = now;
      if (now - tick >= 500) {
        const rate = (progress.sent - previous) * 1000 / (now - tick);
        speed = speed ? speed * .65 + rate * .35 : rate;
        previous = progress.sent;
        tick = now;
      }
      this.change(id, { sent: progress.sent, size: progress.total, sizeKnown: true, speed });
    });
    let result;
    try {
      result = download ? await api.download(id) :
        await api.upload({ id, projectId, target, relative, path, keepBoth, overwrite });
    } catch {
      result = { error: download ? '下载中断，请检查连接后重试' : '上传中断，请检查连接后重试' };
    } finally { unsubscribe(); }
    if ('name' in result) {
      const done = this.change(id, { state: 'done', name: result.name,
        ...(result.size !== undefined && { size: result.size, sent: result.size, sizeKnown: true }) });
      if (!done) return;
      for (const listener of download ? this.downloaded : this.completed) {
        try { listener(done); }
        catch (error) { console.error('传输完成通知失败', error); }
      }
    } else if ('error' in result) this.change(id, { state: 'failed', error: result.error });
    else if ('conflict' in result) this.change(id, { state: 'failed',
      error: '远端文件已变化，请重试并重新确认' });
    else this.change(id, { state: 'cancelled' });
  }
}

export const projectUploads = new ProjectTransferQueue();
