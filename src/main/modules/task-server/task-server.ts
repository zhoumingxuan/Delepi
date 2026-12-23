import * as events from '../../constants/events';
import { ERR_ABORTED, ERR_CONVERSATION_RUNNING } from '../../constants';
import { configManager } from '../config/config-manager';
import { eventBus, type EventName } from '../event-bus/event-bus';
import { abortTitleGeneration, runMainAgent, type MainAgentOptions } from '../main-agent/main-agent';
import { getRunningAssistantMessage } from '../main-agent/running-assistant-message-map';
import { answerMainQuestion } from '../main-agent/ask-user';
import { refreshMainTools } from '../main-agent/prompt';
import {
  clearExecutorTaskRecords, countRunningExecutorTasks, queryExecutorTaskRecord, sendTaskUserMessage,
  stopExecutorTask, taskSignals,
} from '../executor-agent/executor-task-record-store';
import { pythonManager } from '../python';
import type { PythonStatus } from '../python/python-manager';
import { selectProjectSsh } from '../ssh/client';
import { setWatchRuntimeRunning } from '../watch/watch-runtime-flag';
import { createChannel } from './channel';
import { connectDesktop, type DesktopServices } from './desktop';

// 独立进程只运行任务。数据库迁移、值守轮询、系统凭据和窗口由桌面端管理。
const port = process.parentPort;
let shuttingDown = false;
const active = new Map<string, { id: number; controller: AbortController }>();
function configure(watch: boolean, python: PythonStatus) {
  configManager.reload();
  pythonManager.useRuntime(python);
  setWatchRuntimeRunning(watch);
  refreshMainTools();
}

const commands = {
  configure,
  async run(id: number, options: Omit<MainAgentOptions, 'signal'>) {
    const { conversationId, executionTarget, watchCommandContext } = options;
    if (active.has(conversationId)) throw Error(ERR_CONVERSATION_RUNNING);
    const controller = new AbortController();
    active.set(conversationId, { id, controller });
    try {
      if (executionTarget?.kind === 'ssh') selectProjectSsh(executionTarget.ssh, id);
      const result = await runMainAgent({ ...options, signal: controller.signal });
      return { result, watchCommandContext };
    } catch (error) {
      // 邮件可能在后续步骤失败前已发出，失败也要交还回执状态。
      return { error: error instanceof Error ? error.message : String(error), watchCommandContext };
    } finally {
      active.delete(conversationId);
      if (shuttingDown && !active.size) setImmediate(() => process.exit(0));
      if (executionTarget?.kind === 'ssh') selectProjectSsh(undefined, id);
    }
  },
  cancel(conversationId: string, id: number) {
    const run = active.get(conversationId);
    if (run?.id === id) run.controller.abort(new Error(ERR_ABORTED));
  },
  snapshot(conversationId: string) {
    return { running: getRunningAssistantMessage(conversationId), tasks: taskSignals(conversationId) };
  },
  stop(conversationId: string, delegateCallId: string) {
    const result = stopExecutorTask(conversationId, delegateCallId);
    return { result, last: result.stopped && countRunningExecutorTasks(conversationId) === 0, id: active.get(conversationId)?.id };
  },
  answerQuestion: answerMainQuestion,
  record: queryExecutorTaskRecord,
  message: sendTaskUserMessage,
  cancelTitle: abortTitleGeneration,
  clear(conversationId: string) {
    abortTitleGeneration(conversationId);
    clearExecutorTaskRecords(conversationId);
  },
  shutdown() {
    shuttingDown = true;
    for (const { controller } of active.values()) controller.abort(new Error(ERR_ABORTED));
    if (!active.size) process.exit(0);
  },
};
export type TaskCommands = typeof commands;

const channel = createChannel<DesktopServices>(packet => port.postMessage(packet), commands);
connectDesktop(channel);
for (const [key, name] of Object.entries(events)) {
  if (key.endsWith('_EVENT')) eventBus.on(name as EventName, payload => channel.notify('event', name as EventName, payload));
}
port.on('message', ({ data }) => void channel.receive(data));
port.postMessage({ kind: 'ready' });
