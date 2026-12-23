import { dialog, type BrowserWindow } from 'electron';
import { registerTaskNotifications } from './task-notifications';
import { createProjectUploads } from './project-uploads';
import { IPC_DIALOG, IPC_PROJECT_FILES, IPC_PROJECTS, IPC_SSH } from '@shared/ipc-channels';
import {
  ACTIVE_MEMORY_LIMIT, listActiveMemories, readSmartEditSettings, saveSetting,
  assignProject, getProjectById, ProjectConfigError,
} from '../db';
import type { Project } from '@shared/projects';
import type { UploadHistoryChange } from '@shared/project-files';
import { showWindow } from './workspace-windows';
import { treeChange } from '@shared/project-location';
import { registerScreenLock } from '../modules/screen-lock';
import { registerWorkspacePanels } from './workspace-panels';
import { saveCredentials, forgetCredentials } from '../modules/ssh/credentials';
import { loadWorkspaceProjects, removeWorkspaceProject, saveWorkspaceProject } from '../modules/ssh/project-credentials';
import { checkProjectSsh, closeProjectSsh, closeWindowProjects, openProjectSsh, retireTemporarySsh } from '../modules/ssh/client';
import { refreshRemote } from '../modules/ssh/directory';
import { list, readText, saveText } from '../modules/project-files/text';
import { changes, versions } from '../modules/project-files/versions';
import { projectGit } from '../modules/project-files/git';
import { modify } from '../modules/project-files/tree';
import { saveAs } from '../modules/project-files/save-as';
import { uploadHistory } from '../modules/project-files/upload-history';
import { checkRoot } from '../modules/project-files/root';
import { officeCopies, preview, saveWord } from '../modules/project-files/office';
import { pythonManager } from '../modules/python';
import { configManager } from '../modules/config/config-manager';
import { createSmartEditService } from '../modules/smart-edit/service';
import { toMemoryDisplayItem } from '../tools/memory-tools';

// 主窗口和独立编辑器共用同一份配置、记忆库和文件服务。编辑会话按各编辑器的 ID 隔离。
export function registerWindowIpc(mainWindow: BrowserWindow, openMainWindow: () => void) {
  const owner = mainWindow.webContents;
  const ownerId = owner.id;
  const uploads = createProjectUploads(mainWindow);
  registerTaskNotifications(mainWindow);
  const panels = registerWorkspacePanels(mainWindow);
  registerScreenLock(mainWindow, panels.setLocked);
  owner.ipc.on(IPC_DIALOG.SHOW_WORKSPACE, event => {
    if (event.senderFrame !== owner.mainFrame) return;
    showWindow(mainWindow);
  });
  owner.ipc.on(IPC_DIALOG.OPEN_MAIN, event => {
    if (event.senderFrame === owner.mainFrame) openMainWindow();
  });
  owner.ipc.handle(IPC_SSH.SAVE, (event, target: unknown, draft: unknown) => {
    if (event.senderFrame !== owner.mainFrame) return { error: '无法保存凭据' };
    return saveCredentials(target, draft);
  });
  owner.ipc.handle(IPC_SSH.FORGET, (event, target: unknown) => {
    if (event.senderFrame === owner.mainFrame) return forgetCredentials(target);
  });
  owner.ipc.handle(IPC_SSH.CHECK, (event, target: unknown, draft: unknown) => {
    if (event.senderFrame !== owner.mainFrame) return 'failed';
    return checkProjectSsh(target, draft);
  });
  owner.ipc.on(IPC_SSH.SELECT_PROJECT, (event, projectId: string, retry?: boolean) => {
    if (event.senderFrame !== owner.mainFrame || typeof projectId !== 'string') return;
    const project = getProjectById(projectId);
    if (!project?.ssh || project.isLocal) return;
    openProjectSsh(projectId, project.ssh, ownerId, (state, reason) => {
      if (!owner.isDestroyed()) owner.send(IPC_SSH.PROJECT_STATE, { projectId, state, reason });
    }, retry);
  });
  let pythonReady: Promise<unknown> | undefined;
  const smartEdit = createSmartEditService(readSmartEditSettings, value => saveSetting('smartEdit', value),
    async rect => {
      const { x, y, width, height } = rect;
      const source = panels.captureWindow(rect.panel);
      if (!source?.isFocused() || ![x, y, width, height].every(Number.isInteger) ||
          x < 0 || y < 0 || width < 32 || height < 32 || width * height > 16000000) return;
      const image = await source.webContents.capturePage({ x, y, width, height });
      if (image.isEmpty()) return;
      const size = image.getSize();
      // getSize 返回逻辑尺寸。仅含高 DPI 表示时，先折算成实际像素再生成 1x JPEG。
      const factors = image.getScaleFactors();
      const density = factors.includes(1) ? 1 : factors[0];
      const scale = Math.min(density, Math.sqrt((1024 * 768) / (size.width * size.height)));
      const scaled = scale !== 1 || density !== 1 ? image.resize({
        width: Math.max(1, Math.floor(size.width * scale)),
        height: Math.max(1, Math.floor(size.height * scale)),
      }) : image;
      return scaled.toJPEG(86);
    }, {
      activeMemoryItems: origin => listActiveMemories(ACTIVE_MEMORY_LIMIT, origin)
        .map(record => toMemoryDisplayItem(record, origin.conversationId)),
      async preparePython() {
        if (configManager.getSettings().useBuiltinPython) {
          await (pythonReady ??= pythonManager.init().finally(() => { pythonReady = undefined; }));
        }
      },
      send: event => { if (!owner.isDestroyed()) owner.send(IPC_PROJECT_FILES.ASSISTANT_EVENT, event); },
    });
  const releaseResources = () => {
    smartEdit.close();
    closeWindowProjects(ownerId, uploads.busy() ? uploads.stop() : undefined);
  };
  owner.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) releaseResources();
  });
  owner.on('render-process-gone', releaseResources);
  owner.once('destroyed', releaseResources);

  const { createCopy, saveCopy } = officeCopies(async (name, extension) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存本机副本', defaultPath: name, filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
    });
    return result.canceled ? undefined : result.filePath;
  });
  function handleFile<T extends unknown[]>(channel: string, handler: (...args: T) => Promise<unknown>) {
    owner.ipc.handle(channel, (event, ...args: T) => {
      if (event.senderFrame !== owner.mainFrame) return { error: '无法访问文件' };
      return handler(...args);
    });
  }
  function handleProject<T extends unknown[]>(channel: string, run: (...args: T) => unknown) {
    handleFile(channel, async (...args: T) => {
      try { return await run(...args); }
      catch (error) {
        return { error: error instanceof ProjectConfigError ? error.message : '项目数据读写失败' };
      }
    });
  }
  handleProject(IPC_PROJECTS.LOAD, loadWorkspaceProjects);
  handleProject(IPC_PROJECTS.SAVE, async (value: Project) => {
    const { project, previous } = await saveWorkspaceProject(value);
    const ssh = project.isLocal ? undefined : project.ssh;
    await uploads.stop(project.id, ssh);
    closeProjectSsh(project.id, ssh);
    retireTemporarySsh(previous, ssh);
    if (previous?.authId && previous.authId !== project.ssh?.authId) void forgetCredentials(previous);
    return project;
  });
  handleProject(IPC_PROJECTS.ASSIGN, (conversationId: string, projectId: string) => {
    assignProject(conversationId, projectId);
    return true;
  });
  handleProject(IPC_PROJECTS.REMOVE, async (id: string) => {
    const ssh = await removeWorkspaceProject(id);
    await uploads.stop(id);
    closeProjectSsh(id);
    retireTemporarySsh(ssh);
    if (ssh?.authId) void forgetCredentials(ssh);
    return true;
  });

  handleFile(IPC_PROJECT_FILES.SMART_EDIT, smartEdit.handle);
  handleFile(IPC_PROJECT_FILES.LIST, list);
  handleFile(IPC_PROJECT_FILES.REFRESH_REMOTE, refreshRemote);
  handleFile(IPC_PROJECT_FILES.SELECT_UPLOAD, uploads.select);
  handleFile(IPC_PROJECT_FILES.CHECK_UPLOADS, uploads.check);
  handleFile(IPC_PROJECT_FILES.UPLOAD, uploads.upload);
  handleFile(IPC_PROJECT_FILES.CANCEL_UPLOAD, uploads.cancel);
  handleFile(IPC_PROJECT_FILES.UPLOAD_HISTORY, async (change?: UploadHistoryChange) => {
    const records = await uploadHistory(change);
    return change === undefined ? records : [];
  });
  owner.ipc.on(IPC_PROJECT_FILES.PASTE_FILES, event => {
    if (event.senderFrame === owner.mainFrame) owner.paste();
  });
  handleFile(IPC_PROJECT_FILES.CHECK_ROOT, checkRoot);
  handleFile(IPC_PROJECT_FILES.VERSIONS, versions);
  handleFile(IPC_PROJECT_FILES.CHANGES, changes);
  handleFile(IPC_PROJECT_FILES.GIT, projectGit);
  handleFile(IPC_PROJECT_FILES.MODIFY, async (...args: Parameters<typeof modify>) => {
    const result = await modify(...args);
    const { action } = args[0];
    if ('ok' in result && (action === 'rename' || action === 'delete') && !owner.isDestroyed()) {
      owner.send(IPC_PROJECT_FILES.CHANGED, treeChange(args[0]));
    }
    return result;
  });
  handleFile(IPC_PROJECT_FILES.SAVE_AS, saveAs(async defaultPath => {
    const result = await dialog.showSaveDialog(mainWindow, { title: '另存为', defaultPath });
    return result.canceled ? undefined : result.filePath;
  }));
  handleFile(IPC_PROJECT_FILES.READ, readText);
  handleFile(IPC_PROJECT_FILES.SAVE, saveText);
  handleFile(IPC_PROJECT_FILES.SAVE_WORD, saveWord);
  handleFile(IPC_PROJECT_FILES.PREVIEW, preview);
  handleFile(IPC_PROJECT_FILES.COPY, createCopy);
  handleFile(IPC_PROJECT_FILES.SAVE_COPY, saveCopy);
  return uploads;
}
