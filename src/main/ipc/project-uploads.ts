import { dialog, type BrowserWindow } from 'electron';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import type { ProjectTransfer, ProjectUpload, UploadCheck, UploadResult, UploadSource } from '@shared/project-files';
import type { ProjectSsh } from '@shared/project-ssh';
import { getProjectById } from '../db';
import { sameProjectSsh } from '../modules/ssh/client';
import { fileOperation } from '../modules/project-files/common';
import { chooseDownload, downloadProjectFile, type DownloadTarget } from '../modules/project-files/save-as';
import { checkProjectUploads, uploadProjectFile } from '../modules/project-files/upload';

const changed = { error: '远端项目已变更，请重新选择上传目录' };
type Transfer = {
  request: ProjectTransfer;
  destination?: DownloadTarget;
  controller?: AbortController;
  done?: Promise<UploadResult>;
};
type TransferAction = (signal: AbortSignal, progress: (sent: number, total: number) => void) => Promise<UploadResult>;

function projectTarget({ projectId, target }: Pick<UploadCheck, 'projectId' | 'target'>) {
  const project = getProjectById(projectId);
  if (target && project?.ssh && !project.isLocal && sameProjectSsh(project.ssh, target)) return project.ssh;
}

export function createProjectUploads(window: BrowserWindow) {
  const owner = window.webContents;
  let closing = false;
  const transfers = new Map<string, Transfer>();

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

  async function run(transfer: Transfer, action: TransferAction): Promise<UploadResult> {
    const { id } = transfer.request;
    const controller = new AbortController();
    transfer.controller = controller;
    transfers.set(id, transfer);
    let last = 0;
    function progress(sent: number, total: number) {
      const now = Date.now();
      if (sent && sent < total && now - last < 150) return;
      last = now;
      if (!controller.signal.aborted && !owner.isDestroyed()) {
        owner.send(IPC_PROJECT_FILES.UPLOAD_PROGRESS, { id, sent, total });
      }
    }
    try {
      transfer.done = action(controller.signal, progress);
      return await transfer.done;
    } finally { transfers.delete(id); }
  }

  async function upload(request: ProjectUpload): Promise<UploadResult> {
    if (closing) return { cancelled: true };
    if (!request.id || transfers.has(request.id)) return { error: '上传请求重复' };
    const target = projectTarget(request);
    if (!target) return changed;
    return run({ request }, (signal, progress) => uploadProjectFile({ ...request, target }, signal, progress));
  }

  // 保存位置只由系统对话框选择。排队期间不占用 SSH，开始下载时仅接收此窗口的请求 ID。
  async function selectDownload(request: ProjectTransfer) {
    if (closing) return { error: '窗口正在关闭，无法下载文件' };
    const { id, relative } = request;
    if (!id || transfers.has(id)) return { error: '下载请求重复' };
    const target = projectTarget(request);
    if (!target) return { error: '远端项目已变更，请重新选择文件' };
    const transfer: Transfer = { request: { ...request, target } };
    transfers.set(id, transfer);
    return fileOperation('无法使用此保存位置，请重新选择', async () => {
      try {
        const destination = await chooseDownload(relative, async defaultPath => {
          const result = await dialog.showSaveDialog(window, {
            title: '下载到本机', buttonLabel: '下载', defaultPath,
            properties: process.platform === 'linux' ? ['showOverwriteConfirmation'] : undefined,
          });
          return result.canceled ? undefined : result.filePath;
        });
        if (!destination || transfers.get(id) !== transfer || owner.isDestroyed()) return null;
        for (const other of transfers.values()) {
          if (other.destination?.key === destination.key) return { error: '此保存位置已有同名文件在下载，请更换文件名' };
        }
        transfer.destination = destination;
        return { path: destination.path, name: destination.name };
      } finally {
        if (!transfer.destination && transfers.get(id) === transfer) transfers.delete(id);
      }
    });
  }

  async function download(id: string): Promise<UploadResult> {
    const transfer = transfers.get(id);
    if (!transfer || closing) return { cancelled: true };
    const { request, destination } = transfer;
    if (!destination || transfer.controller) return { error: '下载请求无效' };
    return run(transfer, async (signal, progress) => {
      if (!projectTarget(request)) return { error: '远端项目已变更，请重新选择文件' };
      return downloadProjectFile(request, destination, signal, progress);
    });
  }

  async function cancel(id: string) {
    const transfer = transfers.get(id);
    if (transfer?.controller) transfer.controller.abort();
    else transfers.delete(id);
  }

  async function stop(projectId?: string, next?: ProjectSsh) {
    const pending = [];
    for (const { request, done } of transfers.values()) {
      if (projectId && request.projectId !== projectId) continue;
      if (next && sameProjectSsh(next, request.target)) continue;
      void cancel(request.id);
      if (done) pending.push(done);
    }
    await Promise.allSettled(pending);
  }

  return {
    select, check, upload, selectDownload, download, cancel, stop, busy: () => transfers.size > 0,
    setClosing: (value: boolean) => { closing = value; },
  };
}
