import { createContext } from 'react';
import { IPC_PROJECT_FILES } from '@shared/ipc-channels';
import { memoryChoices, type AssistantEvent, type AssistantQuestion, type AssistantUpdate, type CompressionStatus,
  type EditorProject, type EditorRect, type EditSource, type OpenEditorFile } from '@shared/smart-edit';
import type { ChatMessage } from '../hooks/useChat';

export type AssistantRow = {
  question?: string; file?: string; final?: boolean; thinking?: string; content?: string; tools?: ChatMessage[]; error?: string;
  compression?: CompressionStatus;
  confirmations?: (Pick<AssistantQuestion, 'callId' | 'question' | 'memories'> & { answer: string })[];
};
export type PendingQuestion = AssistantQuestion & {
  sourcePath: string;
  choice?: number | 'custom'; customAnswer: string; submitted?: string; error?: string;
};
export function selectedAnswer({ choice, customAnswer, options }: PendingQuestion) {
  return choice === 'custom' ? customAnswer : choice === undefined ? '' : options[choice];
}
type State = { input: string; rows: AssistantRow[]; busy: boolean; expanded: boolean; height?: number; pending?: PendingQuestion };
export type AssistantSession = ReturnType<typeof createAssistantSession>;
// null 为后台标签，undefined 为未从项目打开的文件。
export const AssistantContext = createContext<AssistantSession | null | undefined>(null);

export function createAssistantSession(project: EditorProject, openFiles: (id: string) => OpenEditorFile[]) {
  const id = crypto.randomUUID();
  const listeners = new Set<() => void>();
  let state: State = { input: '', rows: [], busy: false, expanded: false };
  let frame = 0;
  let active = '';
  let unsubscribe: (() => void) | undefined;
  let stopped = false;
  // 报错保留思考（重试复位）：true = retry 事件后、新 attempt 首个思考增量到达前——
  //   此区间保留上一 attempt 已产生的 thinking（不清空），首个思考增量到达时整体替换（防双份累积）。
  let replaceThinkingOnNextDelta = false;
  const request = window.electronAPI.projectFiles.smartEdit;
  void request({ action: 'open', id, project });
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
  function receive(event: AssistantUpdate, sourcePath: string) {
    if (event.type === 'question') {
      update({ pending: { ...event, sourcePath, customAnswer: '' } });
      return;
    }
    const rows = state.rows.slice();
    const last = rows.at(-1)!;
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
        const { callId, question, submitted: answer, memories } = pending;
        // 同一轮可以依次确认多件事。拒绝保留用户决定，真正的工具错误由调用记录展示。
        if (event.success || (memories && answer === memoryChoices[1])) {
          current.confirmations = [...(last.confirmations ?? []), { callId, question, answer, memories }];
        }
        update({ rows, pending: undefined });
        return;
      }
    } else {
      if (last.tools || last.compression) rows.push({});
      const index = rows.length - 1;
      const row = rows[index];
      if (event.type === 'turn') {
        replaceThinkingOnNextDelta = false;
        rows[index] = { content: event.content, thinking: event.thinking, final: !event.calls.length };
        if (event.calls.length) {
          const createdAt = new Date().toISOString();
          rows.push({ tools: event.calls.map(call => ({
            id: call.id, role: 'tool', content: '', status: 'loading', createdAt,
            toolCall: { callId: call.id, name: call.name, arguments: call.arguments, status: 'loading', startedAt: createdAt },
          })) });
        }
      } else if (event.type === 'retry') {
        // 报错保留思考：重试复位不清空已产生的思考（正文按原语义回退清空）；
        //   新 attempt 首个思考增量到达时再整体替换保留值（防 attempt 间双份累积）。
        rows[index] = row.thinking ? { thinking: row.thinking } : {};
        replaceThinkingOnNextDelta = true;
      } else {
        const key = event.type === 'content' ? 'content' : 'thinking';
        if (key === 'thinking' && replaceThinkingOnNextDelta) {
          rows[index] = { ...row, thinking: event.delta };
          replaceThinkingOnNextDelta = false;
        } else {
          rows[index] = { ...row, [key]: (row[key] ?? '') + event.delta };
        }
      }
    }
    if (state.expanded) update({ rows }, true);
    else state = { ...state, rows };
  }
  function unsubscribeAnswer() {
    unsubscribe?.();
    unsubscribe = undefined;
    active = '';
  }
  const session = {
    id,
    project,
    close() {
      unsubscribeAnswer();
      if (frame) cancelAnimationFrame(frame);
      listeners.clear();
      void request({ action: 'close', id });
    },
    newConversation() {
      unsubscribeAnswer();
      void request({ action: 'newConversation', id });
      replaceThinkingOnNextDelta = false;
      update({ input: '', busy: false, rows: [], pending: undefined });
    },
    setInput: (input: string) => update({ input }),
    // 分屏优先在发起提问的文件旁作答。切走该标签时，仅在本窗口的一个可见编辑区继续。
    showsQuestion(path: string) {
      const source = state.pending?.sourcePath;
      if (!source || path === source) return true;
      const visible = openFiles(id).filter(file => file.visible);
      return !visible.some(file => file.path === source) && visible[0]?.path === path;
    },
    choose(choice: number | 'custom', customAnswer?: string) {
      const { pending } = state;
      if (!pending || stopped || pending.submitted) return;
      update({ pending: { ...pending, choice, customAnswer: customAnswer ?? pending.customAnswer, error: undefined } });
    },
    async answer(questionId: string, decision?: typeof memoryChoices[number]) {
      const { pending } = state;
      if (!active || stopped || !pending || pending.questionId !== questionId || pending.submitted) return;
      const answer = pending.memories ? decision : selectedAnswer(pending);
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
    expand: (expanded: boolean) => update({ expanded }),
    resize: (height?: number) => {
      if (state.height !== height) update({ height }, true);
    },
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
        if (!stopped && event.requestId === requestId) receive(event.update, source.path);
      });
      let error = '';
      try {
        const response = await request({ action: 'ask', id, requestId, project, source, files: openFiles(id), question, rect });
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
        if (last.tools) rows[rows.length - 1] = { ...last, tools: last.tools.map(item =>
          item.status === 'loading' && item.toolCall ? { ...item, status: 'abort',
            toolCall: { ...item.toolCall, status: 'error', finishedAt: new Date().toISOString() } } : item) };
        rows.push({ error: stopped ? '已停止回答' : error });
      }
      update({ busy: false, rows, pending: undefined });
    },
  };
  return session;
}
