/**
 * 记忆管理 IPC 载荷类型（主进程 / preload / 渲染端三方共用）
 *
 * 形状与 src/main/db/repositories/memory.repo.ts 的 MemoryRecordView / MemoryRelatedItem /
 * MemoryQueryOutcome / MemoryDeleteOutcome 一一对应：
 * - 主进程 handler 把仓储返回值直接赋给本文件的类型，字段缺失或不一致会在 tsc 阶段报错；
 * - 渲染端只依赖本文件，不 import 主进程模块（保持渲染端类型边界）。
 */

/** 记忆类型：任意非空字符串（不再限定枚举取值；录入时的非空校验由仓储层执行） */
export type MemoryType = string;

/** 关联记忆项：被关联记忆ID + 标题 + 适用场景；目标记忆不存在时标题与适用场景为空串（渲染端据此标识「已失效」） */
export interface MemoryRelatedItem {
  id: number;
  title: string;
  applicable_scenes: string;
}

/** 记忆读取视图（memory:list / memory:query 的 records 元素；不返回最近查询时间） */
export interface MemoryRecordView {
  id: number;
  type: MemoryType;
  title: string;
  content: string;
  applicable_scenes: string;
  related_memories: MemoryRelatedItem[];
  /** 本地时区定宽字符串 YYYY-MM-DD HH:mm:ss */
  created_at: string;
}

/** 新增记忆入参元素（memory:record 的 memories 元素） */
export interface MemoryRecordInput {
  type: MemoryType;
  title: string;
  content: string;
  applicable_scenes: string;
  related_ids: number[];
}

/** 新增成功回显的记忆条目（与仓储 MemoryRecordView 同源） */
export interface MemoryRecordItem {
  id: number;
  type: MemoryType;
  title: string;
  content: string;
  applicable_scenes: string;
  related_memories: MemoryRelatedItem[];
  created_at: string;
}

/** 排序方向：desc = 创建时间（录入时间）从新到旧（默认），asc = 从旧到新 */
export type MemorySortDirection = 'desc' | 'asc';

/** memory:list 请求参数 */
export interface MemoryListParams {
  /** 按记忆类型精确筛选（任意非空字符串；空串表示不筛选） */
  type?: MemoryType;
  /** 按记忆ID精确匹配或标题关键字模糊匹配（服务端 LIKE，% 与 _ 已转义） */
  keyword?: string;
  /** 创建时间闭区间起点 YYYY-MM-DD HH:mm:ss */
  startTime?: string;
  /** 创建时间闭区间终点 YYYY-MM-DD HH:mm:ss */
  endTime?: string;
  sortDirection?: MemorySortDirection;
  /** 页码，从 1 开始 */
  page?: number;
  /** 每页条数（1~100） */
  pageSize?: number;
}

/** memory:list 返回结构 */
export interface MemoryListResult {
  ok: boolean;
  code: string;
  message: string;
  records: MemoryRecordView[];
  total: number;
  page: number;
  pageSize: number;
}

/** memory:query 请求参数 */
export interface MemoryQueryParams {
  ids: number[];
}

/** memory:query 返回结构（missing_ids = 被判定为「记忆失效」的ID） */
export interface MemoryQueryResult {
  ok: boolean;
  code: string;
  message: string;
  records: MemoryRecordView[];
  missing_ids: number[];
}

/** memory:record 请求参数 */
export interface MemoryRecordParams {
  memories: MemoryRecordInput[];
}

/** memory:record 返回结构（整批 fail-fast：任一条非法则整批不写入） */
export interface MemoryRecordResult {
  ok: boolean;
  code: string;
  message: string;
  index: number;
  field: string;
  records: MemoryRecordItem[];
}

/** memory:references 请求参数 */
export interface MemoryReferencesParams {
  ids: number[];
}

/** 删除前引用预览条目 */
export interface MemoryReferenceItem {
  id: number;
  /** 该记忆当前是否存在（false = 已失效，删除时会被跳过） */
  exists: boolean;
  /** 删除前引用了该记忆的其它记忆ID（其与被删记忆的关联记录随删除一并清理） */
  referencedBy: number[];
}

/** memory:references 返回结构 */
export interface MemoryReferencesResult {
  ok: boolean;
  code: string;
  message: string;
  items: MemoryReferenceItem[];
}

/** memory:delete 请求参数 */
export interface MemoryDeleteParams {
  ids: number[];
}

/** 删除结果条目 */
export interface MemoryDeleteItem {
  id: number;
  deleted: boolean;
  /** 删除前引用了该记忆的其它记忆ID（其与被删记忆的关联记录随删除一并清理） */
  referenced_by: number[];
}

/** memory:delete 返回结构 */
export interface MemoryDeleteResult {
  ok: boolean;
  code: string;
  message: string;
  items: MemoryDeleteItem[];
  deletedIds: number[];
}
