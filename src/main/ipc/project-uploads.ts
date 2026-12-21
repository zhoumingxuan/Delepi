import { dialog, type BrowserWindow } from 'electron';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import type { ProjectUpload, UploadCheck, UploadResult, UploadSource } from '@shared/project-files';
import type { ProjectSsh } from '@shared/project-ssh';
import { getProjectById } from '../db';
import { sameProjectSsh } from '../modules/ssh/client';
import { checkProjectUploads, uploadProjectFile } from '../modules/project-files/upload';

const changed = { error: '远端项目已变更，请重新选择上传目录' };

function projectTarget({ projectId, target }: Pick<UploadCheck, 'projectId' | 'target'>) {
  const project = getProjectById(projectId);
  if (target && project?.ssh && !project.isLocal && sameProjectSsh(project.ssh, target)) return project.ssh;
}

export function createProjectUploads(window: BrowserWindow) {
  const owner = window.webContents;
  let closing = false;
  const active = new Map<string, { request: ProjectUpload; controller: AbortController; done: Promise<UploadResult> }>();

  async function select(paths?: string[]) {
    if (paths === undefined) {
      const result = await dialog.showOpenDialog(window, {
        title: '选择要上传的文件', buttonLabel: '上传', properties: ['openFile', 'multiSelections'],
      });
      if (result.canceled) return [];
      paths = result.filePaths;
    }
    if (!Array.isArray(paths)) return { error: '请选择本机文件' };
    const files: UploadSource[] = [];
    for (const file of new Set(paths)) {
      if (typeof file !== 'string' || !path.isAbsolute(file)) return { error: '请选择本机文件' };
      const name = path.basename(file);
      const stat = await lstat(file).catch(() => undefined);
      if (!stat) return { error: '无法读取「' + name + '」，请重新选择' };
      if (!stat.isFile()) return { error: '请选择普通文件，暂不支持文件夹或链接' };
      files.push({ name, size: stat.size, path: file });
    }
    return files;
  }

  async function check(request: UploadCheck) {
    if (closing) return { error: '窗口正在关闭，无法上传文件' };
    const target = projectTarget(request);
    if (!target) return changed;
    return checkProjectUploads({ target, relative: request.relative, names: request.names });
  }

  async function upload(request: ProjectUpload): Promise<UploadResult> {
    if (closing) return { cancelled: true };
    const { id } = request;
    if (!id || active.has(id)) return { error: '上传请求重复' };
    const target = projectTarget(request);
    if (!target) return changed;
    const controller = new AbortController();
    let last = 0;
    const done = uploadProjectFile({ ...request, target }, controller.signal, (sent, total) => {
      const now = Date.now();
      if (sent && sent < total && now - last < 150) return;
      last = now;
      if (!controller.signal.aborted && !owner.isDestroyed()) {
        owner.send(IPC_PROJECT_FILES.UPLOAD_PROGRESS, { id, sent, total });
      }
    });
    active.set(id, { controller, request, done });
    try { return await done; }
    finally { active.delete(id); }
  }

  async function stop(projectId?: string, next?: ProjectSsh) {
    const pending = [];
    for (const { controller, request, done } of active.values()) {
      if (projectId && request.projectId !== projectId) continue;
      if (next && sameProjectSsh(next, request.target)) continue;
      controller.abort();
      pending.push(done);
    }
    await Promise.allSettled(pending);
  }

  return {
    select, check, upload, stop, busy: () => active.size > 0,
    setClosing: (value: boolean) => { closing = value; },
    cancel: async (id: string) => { active.get(id)?.controller.abort(); },
  };
}
