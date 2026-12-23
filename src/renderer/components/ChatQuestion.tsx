import { createContext, memo, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { Button, Typography } from 'antd';
import { CheckOutlined, DownOutlined, UpOutlined } from '@ant-design/icons';
import type { ChatMessage } from '../hooks/useChat';
import { QuestionChoices, type QuestionChoice } from './QuestionChoices';
import { RichMarkdown } from './RichMarkdown';

function parse(value: string | undefined) {
  if (!value) return;
  try { return JSON.parse(value); } catch { return; }
}

export function pendingQuestionId(message: ChatMessage) {
  const call = message.toolCall;
  if (message.role === 'tool' && message.status === 'loading' &&
      call?.name === 'ask_user' && call.status === 'loading' && !call.result) return call.questionId;
}

interface Draft {
  questionId: string;
  choice?: QuestionChoice;
  customAnswer: string;
  submitting?: boolean;
  error?: string;
}
const AnswerContext = createContext<{ draft: Draft; update: (value: Draft) => void; expire: () => void } | null>(null);

// 位于按会话重建的消息列表之外。未提交的答案只留在当前窗口，按问题标识隔离。
export function QuestionDrafts({ conversationId, activeId, onExpired, children }: {
  conversationId: string | null; activeId?: string; onExpired: (id: string, questionId: string) => void; children: ReactNode;
}) {
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const previous = conversationId && drafts.get(conversationId);
  const value = conversationId && activeId ? {
    draft: previous && previous.questionId === activeId ? previous : { questionId: activeId, customAnswer: '' },
    expire: () => onExpired(conversationId, activeId),
    update: (draft: Draft) => setDrafts(all => {
      if (draft.error && all.get(conversationId)?.questionId !== activeId) return all;
      return new Map(all).set(conversationId, draft);
    }),
  } : null;
  useEffect(() => {
    if (!conversationId || activeId || !previous) return;
    setDrafts(all => {
      const next = new Map(all);
      next.delete(conversationId);
      return next;
    });
  }, [conversationId, activeId, previous]);
  return <AnswerContext.Provider value={value}>{children}</AnswerContext.Provider>;
}

function AnswerForm({ question, options, conversationId, questionId }: {
  question: string; options: string[]; conversationId: string; questionId: string;
}) {
  const session = useContext(AnswerContext);
  if (!session || session.draft.questionId !== questionId) return null;
  const { draft, update, expire } = session;
  const { choice, customAnswer, submitting, error } = draft;
  const answer = choice === 'custom' ? customAnswer : choice === undefined ? '' : options[choice];

  async function submit() {
    if (!answer?.trim() || submitting) return;
    update({ ...draft, submitting: true, error: undefined });
    try {
      // 成功后由同一条工具消息切换为已回答状态，避免提前追加一条用户消息。
      await window.electronAPI.chat.answerQuestion({
        conversationId, questionId, answer, optionIndex: typeof choice === 'number' ? choice : null,
      });
    } catch (reason) {
      if (String(reason).includes('问题已失效')) return expire();
      update({ ...draft, submitting: false, error: '提交失败，请重试。' });
    }
  }

  return <div className="chat-question" data-state="pending">
    <QuestionChoices question={question} options={options} choice={choice} customAnswer={customAnswer}
      disabled={!!submitting} error={error} onSubmit={submit} onChoose={(choice, text) =>
        update({ ...draft, choice, customAnswer: text ?? customAnswer, error: undefined })} />
    <Button type="primary" loading={submitting} disabled={!answer?.trim()} onClick={submit}>提交答案</Button>
  </div>;
}

function AnswerHistory({ question, answer, options, optionIndex }: {
  question: string; answer: string; options: string[]; optionIndex?: number | null;
}) {
  const [open, setOpen] = useState(false);
  const list = useId();
  // 自填内容也可能与选项完全相同。只对明确记录了来源的答案标注选择。
  const custom = optionIndex === null;
  return <>
    <div className="chat-answer-summary">
      {question && <RichMarkdown content={question} />}
      {!!options.length && <Button type="link" size="small" aria-expanded={open} aria-controls={list}
        icon={open ? <UpOutlined /> : <DownOutlined />} iconPlacement="end"
        onClick={() => setOpen(!open)}>{open ? '收起选项' : '查看选项'}</Button>}
    </div>
    {open && <ul id={list} className="chat-answer-options" aria-label="原始选项">
      {options.map((option, index) => <li key={index} data-selected={optionIndex === index}>
        {optionIndex === index && <CheckOutlined aria-label="已选择" />}{option}
      </li>)}
      {custom && <li data-selected="true"><CheckOutlined aria-label="已选择" />自行填写</li>}
    </ul>}
    <div className="chat-answer-row">
      {custom && !open && <small>自行填写</small>}
      <div className="chat-answer" aria-label="你的回答">{answer}</div>
    </div>
  </>;
}

export const ChatQuestion = memo(function ChatQuestion({ message, conversationId, activeId }: {
  message: ChatMessage; conversationId?: string | null; activeId?: string;
}) {
  const call = message.toolCall!;
  const args = parse(call.arguments);
  const result = parse(call.result || message.content);
  const text = result?.data?.question ?? args?.question;
  const question = typeof text === 'string' ? text : '';
  const options: string[] = Array.isArray(args?.options)
    ? args.options.filter((value: unknown) => typeof value === 'string' && value.trim()) : [];
  if (activeId && activeId === pendingQuestionId(message) && conversationId && question && options.length >= 2) {
    return <AnswerForm key={activeId} question={question} options={options} conversationId={conversationId} questionId={activeId} />;
  }

  const cancelled = message.status === 'abort' || result?.code === 'ASK_USER_CANCELLED';
  const answer = result?.success && typeof result.data?.answer === 'string' ? result.data.answer : '';
  const failure = typeof result?.message === 'string' && result.message.trim() ? result.message : '问题已失效。';
  if (answer && !cancelled) return <div className="chat-question" data-state="answered">
    <AnswerHistory question={question} answer={answer} options={options} optionIndex={result.data.optionIndex} />
  </div>;
  return <div className="chat-question" data-state={cancelled ? 'cancelled' : 'error'}>
    {question && <RichMarkdown content={question} />}
    {cancelled ? <Typography.Text type="secondary">已取消</Typography.Text>
      : <Typography.Text type="danger" role="alert">{failure}</Typography.Text>}
  </div>;
});
