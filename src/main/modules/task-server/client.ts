import { app, dialog, utilityProcess } from 'electron';
import { join } from 'node:path';
import { EXECUTOR_RECORD_SIGNAL_EVENT, MAIN_AGENT_TOOL_CALL_EVENT, MAIN_AGENT_TOOL_RESULT_EVENT } from '../../constants/events';
import { ERR_CONVERSATION_RUNNING } from '../../constants';
import { eventBus } from '../event-bus/event-bus';
import type { MainAgentOptions } from '../main-agent/main-agent';
import { isWatchRuntimeRunning } from '../watch/watch-runtime-flag';
import { registerOutboundMail } from '../watch/outbound-mail-map';
import { pythonManager } from '../python';
import { loginCredentials } from '../ssh/credentials';
import type { DesktopServices } from './desktop';
import { createChannel } from './channel';
import type { TaskCommands } from './task-server';

const host: DesktopServices = {
  credentials: target => loginCredentials(target),
  confirmGit: options => dialog.showMessageBox(options),
  sentMail: entry => { registerOutboundMail(entry); },
  event: (name, payload) => {
    if (name === EXECUTOR_RECORD_SIGNAL_EVENT && 'conversationId' in payload) recorded.add(payload.conversationId);
    if ('questionId' in payload && payload.questionId) {
      const job = jobs.get(payload.conversationId);
      if (job && name === MAIN_AGENT_TOOL_CALL_EVENT) job.questionId = payload.questionId;
      if (job && name === MAIN_AGENT_TOOL_RESULT_EVENT && job.questionId === payload.questionId) delete job.questionId;
    }
    eventBus.emit(name, payload);
  },
};

function startServer() {
  const paths = { packaged: app.isPackaged, userData: app.getPath('userData'), appPath: app.getAppPath() };
  const child = utilityProcess.fork(join(__dirname, 'task-server.js'), [], {
    serviceName: 'Delepi 任务服务',
    env: { ...process.env, DELEPI_TASK_PATHS: JSON.stringify(paths) },
  });
  const channel = createChannel<TaskCommands>(packet => child.postMessage(packet), host);
  let started = false;
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Error('任务服务启动超时，请重试。'));
      child.kill();
    }, 30000);
    child.on('message', packet => {
      if (packet.kind === 'ready') {
        started = true;
        if (closing) return channel.notify('shutdown');
        void channel.call('configure', isWatchRuntimeRunning(), pythonManager.getStatus()).then(() => {
          clearTimeout(timer);
          resolve();
        }, error => { reject(error); child.kill(); });
      } else void channel.receive(packet);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      server = undefined;
      // 只有主程序主动发起的 shutdown 属于正常退出，不能只看服务退出码。
      if (!closing) {
        closing = true;
        console.error('[task-server] 任务服务意外退出，客户端将退出。退出码', code);
        app.exit(1);
        return;
      }
      const error = Error('应用正在退出');
      channel.close(error);
      reject(error);
    });
  });
  return { child, channel, ready, get started() { return started; } };
}

let server: ReturnType<typeof startServer> | undefined;
// 只为有委派记录或正在运行的会话读取快照，普通历史对话直接读库。
const recorded = new Set<string>();
let serial = 0;
const jobs = new Map<string, { id: number; questionId?: string }>();
let closing = false;

// 所有对话和邮件值守共享一个执行进程。异常退出后由下次启动补记取消结果。
export async function runTask({ signal, ...options }: MainAgentOptions) {
  if (closing) throw Error('应用正在退出');
  signal?.throwIfAborted();
  const instance = server ??= startServer();
  await instance.ready;
  signal?.throwIfAborted();
  if (closing) throw Error('应用正在退出');
  const id = ++serial;
  const { conversationId } = options;
  if (jobs.has(conversationId)) throw Error(ERR_CONVERSATION_RUNNING);
  jobs.set(conversationId, { id });
  const cancel = () => instance.channel.notify('cancel', conversationId, id);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const response = await instance.channel.call('run', id, options);
    if (options.watchCommandContext && response.watchCommandContext) {
      Object.assign(options.watchCommandContext, response.watchCommandContext);
    }
    if ('error' in response) throw Error(response.error);
    return response.result;
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (jobs.get(conversationId)?.id === id) jobs.delete(conversationId);
  }
}

export const tasks = {
  awaitingAnswer: (id: string) => !!jobs.get(id)?.questionId,
  async answerQuestion(params: Parameters<TaskCommands['answerQuestion']>[0]) {
    if (!server || !jobs.has(params.conversationId)) throw Error('问题已失效。');
    await server.channel.call('answerQuestion', params);
  },
  configure() {
    if (server?.started && !closing) server.channel.notify('configure', isWatchRuntimeRunning(), pythonManager.getStatus());
  },
  snapshot(conversationId: string) {
    if (jobs.has(conversationId) || recorded.has(conversationId)) return server?.channel.call('snapshot', conversationId);
  },
  record: (params: Parameters<TaskCommands['record']>[0]) => server?.channel.call('record', params)
    ?? { found: false, taskName: '', status: 'completed', latestSeq: 0, entries: [] },
  async stop(conversationId: string, delegateCallId: string) {
    const stopped = await server?.channel.call('stop', conversationId, delegateCallId);
    return {
      result: stopped?.result ?? { stopped: false, taskName: '' },
      last: stopped?.last && stopped.id !== undefined && stopped.id === jobs.get(conversationId)?.id,
    };
  },
  message: (...args: Parameters<TaskCommands['message']>) => server?.channel.call('message', ...args)
    ?? { accepted: false, reason: 'not-found' },
  cancelTitle: (conversationId: string) => server?.channel.call('cancelTitle', conversationId),
  clear(conversationId: string) {
    recorded.delete(conversationId);
    server?.channel.notify('clear', conversationId);
  },
  shutdown() {
    closing = true;
    const instance = server;
    if (!instance) return;
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => instance.child.kill(), 2500);
      instance.child.once('exit', () => { clearTimeout(timer); resolve(); });
      if (instance.started) instance.channel.notify('shutdown');
    });
  },
};
