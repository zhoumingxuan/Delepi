import { app as desktopApp } from 'electron';
import type { SshTarget, SshCredentials } from '../../../shared/project-ssh';
import type { OutboundMailMapEntry } from '../watch/outbound-mail-map';
import type { EventName, EventPayload } from '../event-bus/event-bus';
import type { createChannel } from './channel';

export type DesktopServices = {
  credentials: (target: SshTarget) => Promise<SshCredentials>;
  confirmGit: (options: Electron.MessageBoxOptions) => Promise<Electron.MessageBoxReturnValue>;
  sentMail: (entry: OutboundMailMapEntry) => void;
  event: <K extends EventName>(name: K, payload: EventPayload<K>) => void;
};

export let desktop: ReturnType<typeof createChannel<DesktopServices>> | undefined;
export function connectDesktop(channel: NonNullable<typeof desktop>) { desktop = channel; }

// 任务进程只有应用路径快照。系统凭据和原生对话框仍由主进程操作。
function taskPaths() {
  const paths = JSON.parse(process.env.DELEPI_TASK_PATHS!) as { userData: string; packaged: boolean; appPath: string };
  return {
    isPackaged: paths.packaged,
    getPath: (_key: 'userData') => paths.userData,
    getAppPath: () => paths.appPath,
  };
}
export const app = process.type === 'utility' ? taskPaths() : desktopApp;
