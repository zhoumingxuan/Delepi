/** 模型保留原调用 ID。多项委派以批次 ID 和原始顺序定位任务，单项沿用原 ID。 */
export function delegateTaskId(batchId: string, index: number, count: number): string {
  return count === 1 ? batchId : `${batchId}__task_${index + 1}`;
}

export function getDelegateTaskGroup(callId: string) {
  const match = /^(.+)__task_([1-9]\d*)$/.exec(callId);
  return match ? { batchId: match[1], index: Number(match[2]) - 1 } : undefined;
}
