import { getDelegateTaskGroup } from '@shared/delegate-batch';
import type { ToolCallInfo } from '../components/ToolCallCard';
import type { ChatMessage } from '../hooks/useChat';
import { isDelegatedExecutorToolCall, taskOutput } from './task-output';

export interface DelegateItem {
  call: ToolCallInfo;
  message?: ChatMessage;
  hasRecords: boolean;
  index: number;
}

export type TimelineMessage = ChatMessage & { batch?: DelegateItem[] };

// 声明保留负责人和组名。每项执行结束即可读取快照，不必等本批全部结果落库。
export function delegateTaskOutput({ call, message }: DelegateItem) {
  const latest = message?.toolCall;
  if (!latest || (!latest.result && call.result)) return taskOutput(call);
  return taskOutput({ ...latest, arguments: call.arguments || latest.arguments });
}

// 运行记录和持久结果已按 callId 去重。先归并再分页，避免把同一批的任务切在两页上。
export function groupDelegateBatches(messages: ChatMessage[], records: ChatMessage[] = []): TimelineMessage[] {
  // 最终输出取代虚拟消息后，仍可打开本轮尚未归档的执行记录。
  const available = new Set(records.map(record => record.toolCall?.callId));
  const timeline: TimelineMessage[] = [];
  const groups = new Map<string, Map<string, DelegateItem>>();
  const visible = new Map<string, TimelineMessage>();
  for (const message of messages) {
    if (message.role !== 'tool') {
      groups.clear();
      visible.clear();
      // 声明先于执行记录到达，给尚未回传进度的任务预留原位置和负责人。
      for (const call of message.toolCalls ?? []) {
        if (!isDelegatedExecutorToolCall(call)) continue;
        const group = getDelegateTaskGroup(call.callId);
        if (!group) continue;
        const declarations = groups.get(group.batchId) ?? new Map<string, DelegateItem>();
        declarations.set(call.callId, { call, index: group.index, hasRecords: available.has(call.callId) });
        groups.set(group.batchId, declarations);
      }
    }
    const call = message.toolCall;
    const group = call && isDelegatedExecutorToolCall(call) && getDelegateTaskGroup(call.callId);
    if (!group || !call) {
      timeline.push(message);
      continue;
    }
    const { batchId, index } = group;
    let batch = visible.get(batchId);
    if (!batch) {
      const declarations = groups.get(batchId);
      batch = { ...message, id: 'delegate-batch:' + batchId, content: '', batch: [...(declarations?.values() ?? [])] };
      visible.set(batchId, batch);
      timeline.push(batch);
    }
    const slot = groups.get(batchId)?.get(call.callId);
    if (slot) slot.message = message;
    else batch.batch!.push({ call, index, message, hasRecords: available.has(call.callId) });
  }
  for (const entry of timeline) entry.batch?.sort((a, b) => a.index - b.index);
  return timeline;
}
