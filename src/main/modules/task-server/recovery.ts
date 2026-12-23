import { getDb, getLastStoredMessage, insertMessage } from '../../db';
import { mergeDelegation, storedDelegationTasks } from '../main-agent/delegate-batch';
import { ASK_USER_TOOL_NAME, cancelledQuestion } from '../main-agent/ask-user';

// 批次末工具结果在一次事务中入库。若服务在此之前中断，末条 assistant 尚无配对结果。
// 仅补齐消息，不重放工具，也不改变会话的排序时间。
export function repairInterruptedBatch(conversationId: string): number {
  const last = getLastStoredMessage(conversationId);
  if (last?.role !== 'assistant') return 0;
  const { tool_calls, toolCalls } = last.payload;
  const calls = Array.isArray(tool_calls) ? tool_calls : toolCalls;
  if (!Array.isArray(calls) || !calls.length) return 0;
  const finishedAt = new Date().toISOString();
  const result = JSON.stringify({
    current_task_execution_result: {
      success: false,
      code: 'DELEGATED_TASK_ABORTED',
      message: '任务已取消。执行结果未确认，请核对已完成的操作和文件变更。系统不会自动重试。',
      data: {},
    },
  });
  getDb().transaction(() => {
    for (const call of calls) {
      const payload = {
        toolCallId: call.id ?? '', name: call.function?.name ?? '', arguments: call.function?.arguments ?? '',
        result: call.function?.name === ASK_USER_TOOL_NAME ? JSON.stringify(cancelledQuestion) : result,
        isError: true, startedAt: last.createdAt, finishedAt,
      };
      const tasks = payload.name === 'delegate_executor' ? storedDelegationTasks(call) : undefined;
      insertMessage({
        conversationId,
        role: 'tool',
        payload: tasks ? mergeDelegation(call, tasks.map(task => ({
          ...payload, toolCallId: task.id, arguments: task.function.arguments,
        }))) : payload,
      });
    }
  })();
  return calls.length;
}
