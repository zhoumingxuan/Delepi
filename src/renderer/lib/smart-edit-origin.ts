import { createContext } from 'react';
import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import type { AssistantEvent, AssistantUpdate, EditorProject, EditorRect, EditSource } from '@shared/smart-edit';
import type { ChatMessage } from '../hooks/useChat';

export type AssistantRow = {
  question?: string; file?: string; final?: boolean; thinking?: string; content?: string; tools?: ChatMessage[]; error?: string;
};
type State = { input: string; rows: AssistantRow[]; busy: boolean; expanded: boolean };
export type AssistantSession = ReturnType<typeof createAssistantSession>;
// null 为后台标签，undefined 为未从项目打开的文件。
export const AssistantContext = createContext<AssistantSession | null | undefined>(null);

export function createAssistantSession(project: EditorProject) {
  const id = crypto.randomUUID();
  const listeners = new Set<() => void>();
  let state: State = { input: '', rows: [], busy: false, expanded: false };
  let frame = 0;
  let active = '';
  let unsubscribe: (() => void) | undefined;
  let stopped = false;
  const request = window.electronAPI.projectFiles.smartEdit;
  function flush() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    for (const listener of listeners) listener();
  }
  function update(change: Partial<State>, stream = false) {
    state = { ...state, ...change };
    if (!stream) flush();
    else if (!frame) frame = requestAnimationFrame(flush);
  }
  function receive(event: AssistantUpdate) {
    const rows = state.rows.slice();
    const last = rows.at(-1)!;
    if (event.type === 'result') {
      const status = event.success ? 'success' : 'error';
      rows[rows.length - 1] = { tools: last.tools?.map(item => item.toolCall?.callId !== event.id ? item : {
        ...item, status, content: event.result,
        toolCall: { ...item.toolCall, result: event.result, status, finishedAt: new Date().toISOString() },
      }) };
    } else {
      if (last.tools) rows.push({});
      const index = rows.length - 1;
      const row = rows[index];
      if (event.type === 'turn') {
        rows[index] = { content: event.content, thinking: event.thinking, final: !event.calls.length };
        if (event.calls.length) {
          const createdAt = new Date().toISOString();
          rows.push({ tools: event.calls.map(call => ({
            id: call.id, role: 'tool', content: '', status: 'loading', createdAt,
            toolCall: { callId: call.id, name: call.name, arguments: call.arguments, status: 'loading', startedAt: createdAt },
          })) });
        }
      } else if (event.type === 'retry') rows[index] = {};
      else {
        const key = event.type === 'content' ? 'content' : 'thinking';
        rows[index] = { ...row, [key]: (row[key] ?? '') + event.delta };
      }
    }
    if (state.expanded) update({ rows }, true);
    else state = { ...state, rows };
  }
  function close() {
    unsubscribe?.();
    unsubscribe = undefined;
    active = '';
    if (state.rows.length) void request({ action: 'close', id });
    update({ input: '', busy: false, rows: [] });
  }
  const session = {
    project, close,
    setInput: (input: string) => update({ input }),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    expand: (expanded: boolean) => update({ expanded }),
    stop() {
      if (!active || stopped) return;
      stopped = true;
      void request({ action: 'stop', id });
    },
    async ask(question: string, source: EditSource, rect?: EditorRect) {
      if (state.busy || !question.trim()) return;
      const requestId = active = crypto.randomUUID();
      stopped = false;
      update({ input: '', rows: [...state.rows, { question, file: source.name }, {}], busy: true });
      unsubscribe = window.electronAPI.on(IPC_PROJECT_FILES.ASSISTANT_EVENT, payload => {
        const event = payload as AssistantEvent;
        if (!stopped && event.requestId === requestId) receive(event.update);
      });
      let error = '';
      try {
        const response = await request({ action: 'ask', id, requestId, project, source, question, rect });
        if ('error' in response) error = response.error;
      } catch { error = '无法连接智能助手，请重试。'; }
      if (requestId !== active) return;
      active = '';
      unsubscribe?.();
      unsubscribe = undefined;
      const rows = state.rows.slice();
      if (error || stopped) {
        const last = rows.at(-1)!;
        if (last.tools) rows[rows.length - 1] = { tools: last.tools.map(item =>
          item.status === 'loading' && item.toolCall ? { ...item, status: 'abort',
            toolCall: { ...item.toolCall, status: 'error', finishedAt: new Date().toISOString() } } : item) };
        rows.push({ error: stopped ? '已停止回答' : error });
      }
      update({ busy: false, rows });
    },
  };
  return session;
}
