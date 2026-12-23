import { randomUUID } from 'node:crypto';
import type { ChatAnswerParams } from '../../types/ipc';
import type { ToolResult } from '../../tools/result';

export const ASK_USER_TOOL_NAME = 'ask_user';

export const cancelledQuestion: ToolResult = {
  success: false, code: 'ASK_USER_CANCELLED', message: '提问已取消，未收到用户答复。',
};

// 同一会话只有一个待答问题。独立标识防止模型复用 callId 时旧答复落入新一轮。
const pending = new Map<string, { questionId: string; answer: (value: string, index?: number | null) => void }>();

export function hasMainQuestion(conversationId: string) {
  return pending.has(conversationId);
}

export function answerMainQuestion({ conversationId, questionId, answer, optionIndex }: ChatAnswerParams): void {
  const current = pending.get(conversationId);
  if (!current || current.questionId !== questionId) throw Error('问题已失效。');
  if (typeof answer !== 'string' || !answer.trim()) throw Error('请选择或填写答案。');
  current.answer(answer.trim(), optionIndex);
}

interface QuestionRequest {
  questionId?: string;
  result: Promise<ToolResult>;
}

function parseQuestion(raw: string): { question: string; options: string[] } | string {
  let input;
  try { input = JSON.parse(raw); } catch { return '提问参数须为 JSON 对象。'; }
  const question = input?.question;
  const choices = input?.options;
  if (typeof question !== 'string' || !question.trim()) return '请提供明确的题干。';
  if (!Array.isArray(choices) || choices.length < 2 ||
      choices.some(choice => typeof choice !== 'string' || !choice.trim())) {
    return '请提供至少两个非空的文字选项。';
  }
  const options = choices.map(choice => choice.trim());
  if (new Set(options).size !== options.length) return '选项不能重复。';
  return { question: question.trim(), options };
}

export function selectMainQuestion<T extends { function: { name: string; arguments: string } }>(calls: T[]): T | undefined {
  const questions = calls.filter(call => call.function.name === ASK_USER_TOOL_NAME);
  if (questions.length <= 1) return questions[0];
  return questions.find(call => typeof parseQuestion(call.function.arguments) !== 'string') ?? questions[0];
}

export function askMainUser(conversationId: string, raw: string, signal?: AbortSignal): QuestionRequest {
  if (signal?.aborted) return { result: Promise.resolve(cancelledQuestion) };
  const parsed = pending.has(conversationId)
    ? '每次只确认一个事项，请依据用户答复判断是否需要追问。'
    : parseQuestion(raw);
  if (typeof parsed === 'string') {
    return { result: Promise.resolve({ success: false, code: 'INVALID_QUESTION', message: parsed }) };
  }
  const { question, options } = parsed;
  const questionId = randomUUID();
  const result = new Promise<ToolResult>(resolve => {
    function finish(response: ToolResult) {
      pending.delete(conversationId);
      signal?.removeEventListener('abort', cancel);
      resolve(response);
    }
    function cancel() { finish(cancelledQuestion); }
    pending.set(conversationId, {
      questionId,
      answer(answer, optionIndex) {
        if (optionIndex != null && (!Number.isInteger(optionIndex) || options[optionIndex] !== answer)) {
          throw Error('选项与答案不符，请重新选择。');
        }
        finish({
          success: true, code: 'OK', message: '用户已回答', data: { question, answer, optionIndex },
        });
      },
    });
    signal?.addEventListener('abort', cancel, { once: true });
  });
  return { questionId, result };
}
