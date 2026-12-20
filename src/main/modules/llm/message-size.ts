/**
 * 计算消息的字符数（用于压缩阈值判断）
 */
export function countStringChars(value: unknown): number {
  if (typeof value === 'string') {
    return value.length;
  }

  if (Array.isArray(value)) {
    return value.reduce((total: number, item: unknown) => total + countStringChars(item), 0);
  }

  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).reduce(
      (total: number, item: unknown) => total + countStringChars(item),
      0,
    );
  }

  return 0;
}
