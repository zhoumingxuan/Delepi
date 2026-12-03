/** core 层通用工具 */

/** 仅接受 YYYY-MM-DD 与 YYYY-MM-DD HH:MM:SS；返回 yyyymmdd 数值键，格式或取值非法返回 null */
export function parseCreatedAtDateKey(createdAt: string | null): number | null {
  if (typeof createdAt !== 'string') {
    return null;
  }
  const parts = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/.exec(createdAt);
  if (parts === null) {
    return null;
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const normalized = new Date(Date.UTC(year, month - 1, day));
  if (
    normalized.getUTCFullYear() !== year ||
    normalized.getUTCMonth() !== month - 1 ||
    normalized.getUTCDate() !== day
  ) {
    return null;
  }
  if (parts[4] !== undefined) {
    const hour = Number(parts[4]);
    const minute = Number(parts[5]);
    const second = Number(parts[6]);
    if (hour > 23 || minute > 59 || second > 59) {
      return null;
    }
  }
  return year * 10000 + month * 100 + day;
}

/** 提取异常的可读文本。 */
export function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 判断文本是否为合法 JSON。 */
export function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** 字符串集合归一：去首尾空白、丢弃空串与非字符串元素并去重。 */
export function normalizeUniqueStrings(values: readonly unknown[]): string[] {
  const normalized: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') {
      continue;
    }
    const text = value.trim();
    if (text && !normalized.includes(text)) {
      normalized.push(text);
    }
  }
  return normalized;
}
