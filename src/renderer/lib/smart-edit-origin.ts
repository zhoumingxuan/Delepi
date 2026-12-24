import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import type { AssistantEvent, AssistantQuestion, AssistantUpdate, CompressionStatus } from '@shared/smart-edit';
import type { ChatMessage } from '../hooks/useChat';

export type AssistantRow = {
  streaming?: boolean;
  question?: string; final?: boolean; thinking?: string; content?: string; tools?: ChatMessage[]; error?: string;
  compression?: CompressionStatus;
  confirmations?: (Pick<AssistantQuestion, 'callId' | 'question'> & { answer: string })[];
};
export type PendingQuestion = AssistantQuestion & {
  choice?: number | 'custom'; customAnswer: string; submitted?: string; error?: string;
};
export function selectedAnswer({ choice, customAnswer, options }: PendingQuestion) {
  return choice === 'custom' ? customAnswer : choice === undefined ? '' : options[choice];
}
type State = { input: string; rows: AssistantRow[]; busy: boolean; shortcut?: boolean; pending?: PendingQuestion };
export type AssistantSession = ReturnType<typeof createAssistantSession>;

export function createAssistantSession() {
  const id = crypto.randomUUID();
  const listeners = new Set<() => void>();
  let state: State = { input: '', rows: [], busy: false };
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
    if (event.type === 'computer') return update({ shortcut: event.shortcut });
    if (event.type === 'question') {
      update({ pending: { ...event, customAnswer: '' } });
      return;
    }
    const rows = state.rows.slice();
    const last = rows.at(-1)!;
    if (event.type === 'discardMessage') {
      // 尚未提交的流式消息才属于本次失败的生成。没有增量时，末行仍是上一条正常记录。
      if (last.streaming) {
        rows[rows.length - 1] = {};
        update({ rows });
      }
      return;
    }
    if (event.type === 'compression') {
      const row = { compression: event.status };
      if (last.tools || last.content || last.thinking) rows.push(row);
      else rows[rows.length - 1] = row;
      update({ rows });
      return;
    }
    if (event.type === 'result') {
      const status = event.success ? 'success' : 'error';
      const current: AssistantRow = { ...last, tools: last.tools?.map(item => item.toolCall?.callId !== event.id ? item : {
        ...item, status, content: event.result,
        toolCall: { ...item.toolCall, result: event.result, status, finishedAt: new Date().toISOString() },
      }) };
      rows[rows.length - 1] = current;
      const { pending } = state;
      if (pending?.submitted && pending.callId === event.id) {
        const { callId, question, submitted: answer } = pending;
        if (event.success) current.confirmations = [{ callId, question, answer }];
        update({ rows, pending: undefined });
        return;
      }
    } else {
      if (last.tools || last.compression) rows.push({});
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
      } else if (event.type === 'retry') {
        rows[index] = row.thinking ? { streaming: true, thinking: row.thinking } : {};
      } else {
        const key = event.type === 'content' ? 'content' : 'thinking';
        rows[index] = { ...row, streaming: true, [key]: (row[key] ?? '') + event.delta };
      }
    }
    update({ rows }, true);
  }
  function unsubscribeAnswer() {
    unsubscribe?.();
    unsubscribe = undefined;
    active = '';
  }
  const session = {
    id,
    close() {
      unsubscribeAnswer();
      if (frame) cancelAnimationFrame(frame);
      void request({ action: 'close', id });
    },
    newConversation() {
      unsubscribeAnswer();
      void request({ action: 'newConversation', id });
      update({ input: '', busy: false, rows: [], pending: undefined, shortcut: undefined });
    },
    setInput: (input: string) => update({ input }),
    choose(choice: number | 'custom', customAnswer?: string) {
      const { pending } = state;
      if (!pending || stopped || pending.submitted) return;
      update({ pending: { ...pending, choice, customAnswer: customAnswer ?? pending.customAnswer, error: undefined } });
    },
    async answer(questionId: string) {
      const { pending } = state;
      if (!active || stopped || !pending || pending.questionId !== questionId || pending.submitted) return;
      const answer = selectedAnswer(pending);
      if (!answer?.trim()) return;
      update({ pending: { ...pending, submitted: answer, error: undefined } });
      let error: string;
      try {
        const response = await request({ action: 'answer', id, requestId: active, questionId, answer });
        if (!('error' in response)) return;
        error = response.error;
      } catch { error = '提交失败，请重试。'; }
      if (state.pending?.questionId === questionId && !stopped) update({ pending: { ...pending, error } });
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    status: () => state.pending ? 'waiting' : state.busy ? (state.shortcut === undefined ? 'busy' : 'computer') : 'idle',
    stop() {
      if (!active || stopped) return;
      stopped = true;
      void request({ action: 'stop', id });
    },
    async ask(question: string) {
      if (state.busy || !question.trim()) return;
      const requestId = active = crypto.randomUUID();
      stopped = false;
      update({ input: '', rows: [...state.rows, { question }, {}], busy: true });
      unsubscribe = window.electronAPI.on(IPC_PROJECT_FILES.ASSISTANT_EVENT, payload => {
        const event = payload as AssistantEvent;
        // 停止请求发出前工具可能已经完成，保留当前请求中在途的回执。
        if (event.requestId === requestId && (!stopped || event.update.type === 'result')) receive(event.update);
      });
      let error = '';
      try {
        const response = await request({ action: 'ask', id, requestId, question });
        if ('error' in response) error = response.error;
      } catch { error = '无法连接智能助手，请重试。'; }
      if (requestId !== active) return;
      active = '';
      unsubscribe?.();
      unsubscribe = undefined;
      const rows = state.rows.slice();
      if (error || stopped) {
        const last = rows.at(-1)!;
        if (last.compression === 'in-progress') rows.pop();
        if (last.tools) {
          const result = stopped || error === '已停止回答' ? '回答已停止，未收到工具结果。' : error;
          rows[rows.length - 1] = { ...last, tools: last.tools.map(item =>
            item.status === 'loading' && item.toolCall ? { ...item, status: 'abort', content: result,
              toolCall: { ...item.toolCall, result, status: 'error', finishedAt: new Date().toISOString() } } : item) };
        }
        rows.push({ error: stopped ? '已停止回答' : error });
      }
      update({ busy: false, rows, pending: undefined, shortcut: undefined });
    },
  };
  return session;
}
