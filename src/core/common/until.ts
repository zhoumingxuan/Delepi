/** core 层通用工具：只依赖标准库与纯 TypeScript 类型，不引用第三方运行时依赖，也不引用项目内业务模块 */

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
