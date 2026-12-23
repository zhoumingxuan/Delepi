import { delegateTaskId } from '../../../shared/delegate-batch';
import type { StoredMessageRecord } from '../../db/types';
import { isRecord } from '../../utils/index';

export type DelegationCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};

export const taskFields = ['task_name', 'member_nickname', 'delivery_spec', 'task_target', 'task_boundary'];
// 历史任务含 delivery_type，新委派由程序按人员的角色补入。
const allowedFields = new Set([...taskFields, 'task_context', 'delivery_dir', 'delivery_type']);
const hasText = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

/** 只校验批次结构。人员、交付类型和目标目录沿用执行者的单项校验。 */
export function splitDelegation(
  call: DelegationCall, batch: unknown = JSON.parse(call.function.arguments),
): { calls: DelegationCall[]; issues: string[] } {
  if (!isRecord(batch)) return { calls: [], issues: ['arguments 须为对象'] };
  const { common_context, group_name, tasks } = batch;
  const issues: string[] = [];
  for (const key of Object.keys(batch)) {
    if (key !== 'common_context' && key !== 'group_name' && key !== 'tasks') issues.push(`不支持字段 ${key}`);
  }
  if (!hasText(common_context)) issues.push('common_context 须为非空字符串');
  if (group_name !== undefined && !hasText(group_name)) issues.push('group_name 须为非空字符串或省略');
  if (!Array.isArray(tasks) || !tasks.length) {
    return { calls: [], issues: [...issues, 'tasks 须为非空数组'] };
  }
  const calls: DelegationCall[] = [];
  tasks.forEach((task: unknown, index) => {
    const path = `tasks[${index}]`;
    if (!isRecord(task)) {
      issues.push(`${path} 须为对象`);
      return;
    }
    for (const key of Object.keys(task)) {
      if (!allowedFields.has(key)) issues.push(`不支持字段 ${path}.${key}`);
    }
    for (const key of taskFields) {
      if (key !== 'task_boundary' && !hasText(task[key])) issues.push(`${path}.${key} 须为非空字符串`);
    }
    if (!Array.isArray(task.task_boundary) || !task.task_boundary.every(hasText)) {
      issues.push(`${path}.task_boundary 须为字符串数组，无边界时填 []`);
    }
    const { task_context, ...fields } = task;
    if (task_context !== undefined && !hasText(task_context)) issues.push(`${path}.task_context 须为非空字符串或省略`);
    if (issues.length) return;
    const context = task_context ? `${common_context}\n\n【任务专属上下文】\n${task_context}` : common_context;
    calls.push({
      id: delegateTaskId(call.id, index, tasks.length),
      type: 'function',
      function: { name: call.function.name, arguments: JSON.stringify({ ...fields, context, group_name }) },
    });
  });
  return { calls: issues.length ? [] : calls, issues };
}

export type ToolPayload = {
  toolCallId: string; name: string; arguments: string; result: string;
  isError: boolean; startedAt: string; finishedAt: string;
};

/** task_index 从 0 开始，指向本次调用的 tasks 下标，与完成顺序无关。 */
export function mergeDelegation(call: DelegationCall, results: ToolPayload[]): ToolPayload {
  const task_results = results.map((item, task_index) => {
    const { task_name, member_nickname } = JSON.parse(item.arguments);
    const { current_task_execution_result } = JSON.parse(item.result);
    return { task_index, task_name, member_nickname, current_task_execution_result };
  });
  return {
    toolCallId: call.id, name: call.function.name, arguments: call.function.arguments,
    result: JSON.stringify({ task_results }), isError: results.some(item => item.isError),
    startedAt: results[0].startedAt,
    finishedAt: results.reduce((latest, item) => item.finishedAt > latest ? item.finishedAt : latest, ''),
  };
}

/** 仅在展示层还原各任务，历史单项调用和普通工具原样保留。 */
export function expandDelegationRecord(message: StoredMessageRecord): StoredMessageRecord[] {
  const { payload } = message;
  if (message.role === 'assistant' && Array.isArray(payload.tool_calls)) {
    const tool_calls = payload.tool_calls.flatMap((call: DelegationCall) => {
      if (call?.function?.name !== 'delegate_executor') return [call];
      return storedDelegationTasks(call) ?? [call];
    });
    return [{ ...message, payload: { ...payload, tool_calls } }];
  }
  if (message.role !== 'tool' || payload.name !== 'delegate_executor') return [message];
  const original = payload as ToolPayload;
  const tasks = storedDelegationTasks({ id: original.toolCallId, type: 'function', function: original });
  if (!tasks) return [message];
  // 中断恢复的取消消息没有逐项结果，所有尚未确认的任务沿用该取消信息。
  let results;
  try { results = JSON.parse(original.result)?.task_results; } catch { return [message]; }
  return tasks.map((task, index) => {
    const result = results?.[index]?.current_task_execution_result;
    return {
      ...message,
      id: delegateTaskId(message.id, index, tasks.length),
      payload: {
        ...original, toolCallId: task.id, arguments: task.function.arguments,
        ...(result && {
          result: JSON.stringify({ current_task_execution_result: result }),
          isError: !result.success,
          startedAt: result.startAt ?? original.startedAt,
          finishedAt: result.finishedAt ?? original.finishedAt,
        }),
      },
    };
  });
}

export function storedDelegationTasks(call: DelegationCall) {
  try {
    const { calls } = splitDelegation(call);
    return calls.length ? calls : undefined;
  } catch {
    return undefined;
  }
}
