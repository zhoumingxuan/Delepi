import type { ToolCallInfo } from '../components/ToolCallCard';
import { pickTaskTitleFromArguments } from './tool-display-names';

function parse(raw?: string) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export function isDelegatedExecutorToolCall(call: ToolCallInfo) {
  return call.isDelegatedExecutor === true || call.name === 'delegate_executor';
}

export function isMemoryAction(name: string) {
  return ['query_memories', 'record_memories', 'delete_memories'].includes(name);
}

export function memorySummary(call: ToolCallInfo) {
  const result = parse(call.result);
  const data = result?.data;
  const count = data?.记忆数量 ?? data?.count ?? data?.deleted_count;
  const entries = data?.记忆列表 ?? data?.memories ?? data?.items;
  const missing = data?.未找到的记忆ID ?? data?.missing_ids;
  return {
    count: typeof count === 'number' ? count : null,
    error: !!call.isError || call.status === 'error' || result?.success === false,
    missing: Array.isArray(missing) ? missing.length : 0,
    entries: (Array.isArray(entries) ? entries : []).filter(Boolean).map(entry => ({
      id: String(entry.记忆ID ?? entry.id ?? ''), title: String(entry.记忆标题 ?? entry.title ?? ''),
      text: String(entry.记忆内容 ?? entry.content ?? ''), deleted: entry.deleted,
    })),
  };
}

export function taskOutput(call: ToolCallInfo) {
  const raw = call.status === 'loading' ? '' : call.result ?? '';
  const decoded = parse(raw);
  const result = decoded?.current_task_execution_result ?? decoded;
  const data = result?.data;
  const report = data?.result?.权威简报内容 ?? data?.result?.简报内容;
  const body = typeof report === 'string' && report.trim() ? report :
    typeof result?.message === 'string' ? result.message : decoded ? '' : raw;
  const args = parse(call.arguments);
  return {
    title: pickTaskTitleFromArguments(call.arguments) ?? '',
    group: typeof args?.group_name === 'string' ? args.group_name.trim() : '',
    member: typeof args?.member_nickname === 'string' ? args.member_nickname : '',
    startedAt: call.startedAt ?? (typeof result?.startAt === 'string' ? result.startAt : undefined),
    finishedAt: call.finishedAt ?? (typeof result?.finishedAt === 'string' ? result.finishedAt : undefined),
    seconds: Number.isFinite(result?.durationSeconds) && result.durationSeconds >= 0 ? Number(result.durationSeconds) : undefined,
    aborted: result?.code === 'DELEGATED_TASK_ABORTED',
    failed: call.isError || call.status === 'error' || result?.success === false,
    warnings: Array.isArray(data?.warnings) ? data.warnings.map(String).join(' · ') : '',
    body, raw,
  };
}
