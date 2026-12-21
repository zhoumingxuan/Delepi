import type { ProjectUpload, UploadSource } from '@shared/project-files';
import type { ProjectSsh } from '@shared/project-ssh';

type Destination = {
  projectId: string; projectName: string; target: ProjectSsh; relative: string;
};
type State = 'waiting' | 'sending' | 'cancelling' | 'cancelled' | 'done' | 'failed' | 'conflict' | 'skipped';
export type UploadItem = Destination & UploadSource & {
  id: string; state: State; sent: number; speed: number; error?: string; keepBoth?: boolean;
};

export const finished = (item: UploadItem) => ['done', 'cancelled', 'skipped'].includes(item.state);

// 队列属于工作区，文件树、停靠面板和独立窗口都只是入口。每次上传固定原项目与目标目录。
class ProjectUploadQueue {
  private items: UploadItem[] = [];
  private active = false;
  private listeners = new Set<() => void>();
  private openListeners = new Set<() => void>();
  private completed = new Set<(destination: Destination) => void>();
  snapshot = () => this.items;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  onOpen = (listener: () => void) => {
    this.openListeners.add(listener);
    return () => { this.openListeners.delete(listener); };
  };
  onComplete = (listener: (destination: Destination) => void) => {
    this.completed.add(listener);
    return () => { this.completed.delete(listener); };
  };
  show = () => this.openListeners.forEach(listener => listener());
  private update(items: UploadItem[]) {
    this.items = items;
    this.listeners.forEach(listener => listener());
  }
  private change(id: string, fields: Partial<UploadItem>) {
    this.update(this.items.map(item => item.id === id ? { ...item, ...fields } : item));
  }
  async add(destination: Destination, paths?: string[]) {
    const files = await window.electronAPI.projectFiles.selectUploadFiles(paths);
    if ('error' in files) throw new Error(files.error);
    if (!files.length) return;
    const added = files.map(file => ({
      ...destination, ...file, id: crypto.randomUUID(), state: 'waiting' as const, sent: 0, speed: 0,
    }));
    this.update([...this.items, ...added]);
    this.show();
    void this.run();
  }
  clear = () => this.update(this.items.filter(item => !finished(item)));
  remove = (id: string) => this.update(this.items.filter(item => item.id !== id || ['sending', 'cancelling'].includes(item.state)));
  skip = (id: string) => this.change(id, { state: 'skipped' });
  retry(item: UploadItem) {
    this.change(item.id, { id: crypto.randomUUID(), state: 'waiting', sent: 0, speed: 0, error: undefined,
      keepBoth: item.keepBoth || item.state === 'conflict' });
    void this.run();
  }
  async cancel(item: UploadItem) {
    if (item.state === 'waiting') return this.change(item.id, { state: 'cancelled' });
    if (item.state !== 'sending') return;
    this.change(item.id, { state: 'cancelling' });
    try { await window.electronAPI.projectFiles.cancelUpload(item.id); }
    catch { this.change(item.id, { state: 'sending' }); }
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
    const { id, target, relative, projectId, path, keepBoth } = item;
    const request: ProjectUpload = { id, projectId, target, relative, path, keepBoth };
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
      this.change(id, { sent: progress.sent, size: progress.total, speed });
    });
    try {
      const result = await api.upload(request);
      if ('name' in result) {
        this.change(id, { state: 'done', name: result.name });
        this.completed.forEach(listener => listener(item));
      } else if ('error' in result) this.change(id, { state: 'failed', error: result.error });
      else this.change(id, { state: 'conflict' in result ? 'conflict' : 'cancelled' });
    } catch {
      this.change(id, { state: 'failed', error: '上传中断，请检查连接后重试' });
    } finally { unsubscribe(); }
  }
}

export const projectUploads = new ProjectUploadQueue();
