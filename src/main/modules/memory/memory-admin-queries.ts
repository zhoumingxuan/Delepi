/**
 * 记忆管理参数校验辅助
 *
 * 与 ipc-handlers.ts 分离的原因：记忆ID列表校验可独立做运行期实测（不依赖 electron / ipcMain），
 * 且避免 ipc-handlers.ts 继续膨胀。
 */

/** 记忆ID列表校验：必须是正整数数组，返回去重后的ID；非法返回 null */
export function parseMemoryIdList(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const ids: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0) {
      return null;
    }
    if (!ids.includes(item)) {
      ids.push(item);
    }
  }
  return ids;
}
