/**
 * 记忆管理 IPC 封装（渲染端唯一调用入口）
 *
 * - 类型来源：src/shared/types/memory.ts（与主进程仓储形状一一对应）
 * - electron.d.ts 已声明 window.electronAPI.memory 分组，本文件不使用 as unknown as 断言；
 *   若 preload 未暴露该分组（例如热更新只重建了渲染端），统一抛出可读中文错误。
 */

import type {
  MemoryDeleteParams,
  MemoryDeleteResult,
  MemoryListParams,
  MemoryListResult,
  MemoryQueryParams,
  MemoryQueryResult,
  MemoryRecordParams,
  MemoryRecordResult,
  MemoryReferencesParams,
  MemoryReferencesResult,
} from '@shared/types/memory';

/** 取 memory 分组；缺失时抛出统一可读错误（由调用方 catch 后展示） */
function requireMemoryApi(): NonNullable<Window['electronAPI']['memory']> {
  const api = window.electronAPI?.memory;
  if (!api) {
    throw new Error('记忆管理接口不可用，请重启应用后重试');
  }
  return api;
}

export const memoryApi = {
  /** 记忆列表（只读 SQL：类型/记忆ID或标题关键字/创建时间范围/创建时间排序/分页） */
  list: (params?: MemoryListParams): Promise<MemoryListResult> => requireMemoryApi().list(params),
  /** 按记忆ID查询（命中会更新最近查询时间并写读取日志；未命中进 missing_ids） */
  query: (params: MemoryQueryParams): Promise<MemoryQueryResult> => requireMemoryApi().query(params),
  /** 手动批量记录记忆（整批 fail-fast；记忆ID由服务端预分配） */
  record: (params: MemoryRecordParams): Promise<MemoryRecordResult> => requireMemoryApi().record(params),
  /** 删除前引用预览（纯只读） */
  references: (params: MemoryReferencesParams): Promise<MemoryReferencesResult> =>
    requireMemoryApi().references(params),
  /** 删除记忆（物理删除；关联记录由主进程在同一事务内一并清理） */
  delete: (params: MemoryDeleteParams): Promise<MemoryDeleteResult> => requireMemoryApi().delete(params),
};
