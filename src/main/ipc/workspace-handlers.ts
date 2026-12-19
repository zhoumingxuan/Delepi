import { dialog, type BrowserWindow } from 'electron';
import { registerTaskNotifications } from './task-notifications';
import { IPC_CONFIG, IPC_DIALOG, IPC_PROJECT_FILES, IPC_SSH } from '@shared/ipc-channels';
import { ACTIVE_MEMORY_LIMIT, listActiveMemories, readSmartEditSettings, saveSetting } from '../db';
import { broadcast } from './workspace-windows';
import { fileLocation, treeChange } from '@shared/project-location';
import type { ProjectPath } from '@shared/project-files';
import { registerScreenLock } from '../modules/screen-lock';
import { registerWorkspacePanels } from './workspace-panels';
import { saveCredentials, forgetCredentials } from '../modules/ssh/credentials';
import { checkProjectSsh, selectProjectSsh } from '../modules/ssh/client';
import { refreshRemote } from '../modules/ssh/directory';
import { list, readText, saveText } from '../modules/project-files/text';
import { changes, versions } from '../modules/project-files/versions';
import { projectGit } from '../modules/project-files/git';
import { modify } from '../modules/project-files/tree';
import { saveAs } from '../modules/project-files/save-as';
import { checkRoot } from '../modules/project-files/root';
import { officeCopies, preview } from '../modules/project-files/office';
import { pythonManager } from '../modules/python';
import { configManager } from '../modules/config/config-manager';
import { createSmartEditService } from '../modules/smart-edit/service';
import { toMemoryDisplayItem, executeMemoryTool } from '../tools/memory-tools';
import { buildMainMemoryRecordTool, buildMainMemoryQueryTool, buildMainMemoryDeleteTool } from '../modules/main-agent/memory-tools';

const editors = new Set<ReturnType<typeof createSmartEditService>>();

// 文件、终端、凭据和截图属于发起窗口，不能捕获首个窗口或覆盖全局处理器。
export function registerWindowIpc(mainWindow: BrowserWindow, openWindow: () => void) {
  const owner = mainWindow.webContents;
  const ownerId = owner.id;
  registerTaskNotifications(mainWindow);
  const saved = (file: ProjectPath) => broadcast(IPC_PROJECT_FILES.CHANGED, { ...fileLocation(file), action: 'save' }, owner, true);
  const panels = registerWorkspacePanels(mainWindow);
  registerScreenLock(mainWindow, panels.setLocked);
  owner.ipc.on(IPC_DIALOG.SHOW_WORKSPACE, event => {
    if (event.senderFrame !== owner.mainFrame) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  owner.ipc.on(IPC_DIALOG.NEW_WINDOW, event => {
    if (event.senderFrame === owner.mainFrame) openWindow();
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
  const selectSsh = (event: Electron.IpcMainEvent, target: unknown) => {
    if (event.senderFrame === owner.mainFrame) selectProjectSsh(target, ownerId);
  };
  owner.ipc.on(IPC_SSH.SELECT_PROJECT, selectSsh);
  const smartEdit = createSmartEditService(readSmartEditSettings, value => {
    saveSetting('smartEdit', value);
    for (const editor of editors) if (editor !== smartEdit) editor.resetSettings();
    broadcast(IPC_CONFIG.CHANGED, { smartEdit: true }, owner, true);
  },
    async rect => {
      const { x, y, width, height } = rect;
      const source = panels.captureWindow(rect.panel);
      if (!source?.isFocused() || ![x, y, width, height].every(Number.isInteger) ||
          x < 0 || y < 0 || width < 32 || height < 32 || width * height > 16000000) return;
      const image = await source.webContents.capturePage({ x, y, width, height });
      if (image.isEmpty()) return;
      const size = image.getSize();
      const scale = Math.min(1, 1600 / Math.max(size.width, size.height));
      const scaled = scale < 1 ? image.resize({ width: Math.round(size.width * scale) }) : image;
      return 'data:image/jpeg;base64,' + scaled.toJPEG(86).toString('base64');
    }, {
      activeMemoryItems: origin => listActiveMemories(ACTIVE_MEMORY_LIMIT, origin)
        .map(record => toMemoryDisplayItem(record, origin.conversationId)),
      memoryTools: [buildMainMemoryRecordTool(), buildMainMemoryQueryTool(), buildMainMemoryDeleteTool()],
      executeMemoryTool,
    }, saved);
  editors.add(smartEdit);
  const releaseResources = () => {
    smartEdit.close();
    selectProjectSsh(undefined, ownerId);
  };
  owner.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) releaseResources();
  });
  owner.on('render-process-gone', releaseResources);
  owner.once('destroyed', () => {
    editors.delete(smartEdit);
    releaseResources();
  });

  const { createCopy, saveCopy } = officeCopies(async (name, extension) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存本机副本', defaultPath: name, filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
    });
    return result.canceled ? undefined : result.filePath;
  }, saved);
  function handleFile<T extends unknown[]>(channel: string, handler: (...args: T) => Promise<unknown>) {
    owner.ipc.handle(channel, (event, ...args: T) => {
      if (event.senderFrame !== owner.mainFrame) return { error: '无法访问文件' };
      return handler(...args);
    });
  }
  handleFile(IPC_PROJECT_FILES.SMART_EDIT, async (request: Parameters<typeof smartEdit.handle>[0]) => {
    // 单独打开文档时，直到真正需要 Python 才初始化运行环境。
    if (request.action === 'reply' && request.approvePython && configManager.getSettings().useBuiltinPython) {
      await pythonManager.init();
    }
    return smartEdit.handle(request);
  });
  handleFile(IPC_PROJECT_FILES.LIST, list);
  handleFile(IPC_PROJECT_FILES.REFRESH_REMOTE, refreshRemote);
  handleFile(IPC_PROJECT_FILES.CHECK_ROOT, checkRoot);
  handleFile(IPC_PROJECT_FILES.VERSIONS, versions);
  handleFile(IPC_PROJECT_FILES.CHANGES, changes);
  handleFile(IPC_PROJECT_FILES.GIT, projectGit);
  handleFile(IPC_PROJECT_FILES.MODIFY, async (...args: Parameters<typeof modify>) => {
    const result = await modify(...args);
    if ('ok' in result) broadcast(IPC_PROJECT_FILES.CHANGED, treeChange(args[0]), owner, true);
    return result;
  });
  handleFile(IPC_PROJECT_FILES.SAVE_AS, saveAs(async defaultPath => {
    const result = await dialog.showSaveDialog(mainWindow, { title: '另存为', defaultPath });
    return result.canceled ? undefined : result.filePath;
  }));
  handleFile(IPC_PROJECT_FILES.READ, readText);
  handleFile(IPC_PROJECT_FILES.SAVE, async (...args: Parameters<typeof saveText>) => {
    const result = await saveText(...args);
    if ('version' in result) saved(args[0]);
    return result;
  });
  handleFile(IPC_PROJECT_FILES.PREVIEW, preview);
  handleFile(IPC_PROJECT_FILES.COPY, createCopy);
  handleFile(IPC_PROJECT_FILES.SAVE_COPY, saveCopy);
}
