/**
 * 记忆（memories）表仓储
 *
 * 职责：
 * 1. 记忆 ID 游标（settings 表标志位）读写与批量预分配
 * 2. 记忆批量记录（整批校验全通过才写入，fail-fast；记忆与关联关系同一事务落库）
 * 3. 记忆查询（按记忆ID / 按创建时间闭区间）+ 查询记录 JSONL + 最近查询时间更新
 * 4. 记忆删除（物理删除；同一事务内清理该记忆作为来源与目标的全部关联记录，回显删除前 referenced_by）
 * 5. 活跃记忆（按最近查询时间降序取前 N 条，空值回落创建时间）
 * 6. 管理界面只读查询（列表分页 / 删除前引用预览，不更新最近查询时间）
 *
 * 关联关系存储：memory_relations 表（memory_id / related_memory_id / created_at），
 * 读取时按 memory_id 一次 JOIN 取回关联记忆的 id / title / applicable_scenes。
 *
 * 关联规则：
 *   【知识】→【知识】；【沉淀经验】→【沉淀经验】或【知识】（单向）。
 *
 * 时间格式统一为本地时区定宽字符串 "YYYY-MM-DD HH:mm:ss"：字典序即时间序，
 * 时间范围查询（字符串比较）与活跃记忆排序（ORDER BY）均依赖该性质，禁止改成带 Z 的 ISO 格式。
 */

import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { getDb } from '../sqlite-adapter';
import { nowIso } from '../helpers';
import { formatCurrentDateTime } from '../../utils/helper';
import { resolveMemoryReadLogDir } from '../../utils/storage-paths';
import { ensureErrorMessage } from '../../utils';
import type {
  MemoryListParams,
  MemoryListResult,
  MemoryReferenceItem,
} from '@shared/types/memory';

// ============================================================
// 记忆类型（枚举即编码：中文标签本身即存储值，避免模型输出与内部标识之间出现映射漂移）
// ============================================================

/** 记忆类型唯一取值来源：校验期逐字比对（===），非法取值一律拒绝整批。 */
export const MEMORY_TYPE_VALUES = ['知识', '沉淀经验'] as const;

/** 记忆类型：两种取值，与 MEMORY_TYPE_VALUES 同源。 */
export type MemoryType = (typeof MEMORY_TYPE_VALUES)[number];

/** 记忆类型 → 中文标签映射（编码即中文，映射为恒等；返回结构与提示词渲染统一取值，禁止散写字面量）。 */
export const MEMORY_TYPE_LABELS: Readonly<Record<MemoryType, string>> = {
  知识: '知识',
  沉淀经验: '沉淀经验',
};

/** 记忆类型守卫：把字符串收窄为 MemoryType。 */
export function isMemoryType(value: string): value is MemoryType {
  return MEMORY_TYPE_VALUES.some((item) => item === value);
}

// ============================================================
// 关联规则矩阵（类型归并后，方向单向，数量不限）
// ============================================================

/**
 * 关联关系矩阵：每个来源类型对应一组允许关联的目标类型。
 * 合法：知识→知识；沉淀经验→沉淀经验、知识。
 * 非法：知识→沉淀经验。
 * 只校验目标类型是否属于 ALLOWED_RELATION[来源类型]，不校验反向（A 关联 B 合法不代表 B 可关联 A）。
 */
export const ALLOWED_RELATION: Readonly<Record<MemoryType, readonly MemoryType[]>> = {
  知识: ['知识'],
  沉淀经验: ['沉淀经验', '知识'],
};

// ============================================================
// 常量
// ============================================================

/** settings 表中「记忆 ID 游标」的键名（标志位） */
export const MEMORY_ID_CURSOR_SETTING_KEY = 'memoryIdCursor';

/** 记忆 ID 游标初始值：0（首个分配的记忆 ID 为 1） */
export const MEMORY_ID_CURSOR_INITIAL = 0;

/** 活跃记忆条数上限（注入编排者提示词的活跃记忆块） */
export const ACTIVE_MEMORY_LIMIT = 20;

/** 按记忆ID 单次查询的返回条数上限 */
export const MAX_MEMORY_QUERY_RESULTS = 200;

/** 适用场景长度上限（记录时逐条校验，超出即整批不写入） */
export const APPLICABLE_SCENES_MAX_LENGTH = 500;

/** 查询记录 JSONL 文件名前缀（完整文件名 memory-read-YYYY-MM-DD.jsonl） */
export const MEMORY_READ_LOG_FILE_PREFIX = 'memory-read-';

/** 记忆系统错误码（工具返回体的 code 字段取值） */
export const MEMORY_ERR = {
  MEMORY_ARGUMENT_INVALID: 'MEMORY_ARGUMENT_INVALID',
  MEMORY_RECORD_INVALID: 'MEMORY_RECORD_INVALID',
  MEMORY_TYPE_INVALID: 'MEMORY_TYPE_INVALID',
  MEMORY_RELATION_NOT_FOUND: 'MEMORY_RELATION_NOT_FOUND',
  MEMORY_RELATION_TYPE_INVALID: 'MEMORY_RELATION_TYPE_INVALID',
  MEMORY_RELATION_SELF_REFERENCE: 'MEMORY_RELATION_SELF_REFERENCE',
  MEMORY_QUERY_LIMIT_EXCEEDED: 'MEMORY_QUERY_LIMIT_EXCEEDED',
  MEMORY_PERSIST_FAILED: 'MEMORY_PERSIST_FAILED',
} as const;

// ============================================================
// 类型
// ============================================================

/** 记忆记录（memories 表一行的领域形态；关联记忆另表存储，不在记录内展开） */
export interface MemoryRecord {
  id: number;
  type: MemoryType;
  title: string;
  content: string;
  applicable_scenes: string;
  created_at: string;
}

/** 关联记忆项：被关联记忆的 ID、标题与适用场景；目标记忆已不存在时 title / applicable_scenes 兜底空串 */
export interface MemoryRelatedItem {
  id: number;
  title: string;
  applicable_scenes: string;
}

/** 记忆读取视图（统一返回结构）：关联记忆项经关联表取得，不返回最近查询时间 */
export interface MemoryRecordView {
  id: number;
  type: MemoryType;
  title: string;
  content: string;
  applicable_scenes: string;
  related_memories: MemoryRelatedItem[];
  created_at: string;
}

/** 活跃记忆块条目（注入编排者提示词的记忆投影，字段集与统一返回结构一致） */
export interface ActiveMemoryEntry {
  id: number;
  type: MemoryType;
  title: string;
  content: string;
  applicable_scenes: string;
  related_memories: MemoryRelatedItem[];
  created_at: string;
}

/** 批量记录结果 */
export interface MemoryRecordBatchOutcome {
  ok: boolean;
  code: string;
  message: string;
  index: number;
  field: string;
  records: MemoryRecordView[];
}

/** 查询结果 */
export interface MemoryQueryOutcome {
  ok: boolean;
  code: string;
  message: string;
  records: MemoryRecordView[];
  missing_ids: number[];
}

/** 删除结果条目 */
export interface MemoryDeleteItem {
  id: number;
  deleted: boolean;
  /** 删除前引用了该记忆的其它记忆ID（其与被删记忆的关联记录随删除一并清理） */
  referenced_by: number[];
}

/** 删除结果 */
export interface MemoryDeleteOutcome {
  ok: boolean;
  code: string;
  message: string;
  items: MemoryDeleteItem[];
  deletedIds: number[];
}

interface MemoryRow {
  id: number;
  type: MemoryType;
  title: string;
  content: string;
  applicable_scenes: string;
  created_at: string;
}

/** 关联记忆行投影（memory_relations LEFT JOIN memories：目标记忆缺失时 title / applicable_scenes 为 null） */
interface MemoryRelatedRow {
  memory_id: number;
  related_id: number;
  title: string | null;
  applicable_scenes: string | null;
}

// ============================================================
// 内部辅助
// ============================================================

/** 值类型描述（错误文案用，避免把对象内容打进报错） */
export function describeMemoryValueType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function failBatch(
  code: string,
  message: string,
  index: number,
  field: string,
): MemoryRecordBatchOutcome {
  return { ok: false, code, message, index, field, records: [] };
}

function failQuery(code: string, message: string): MemoryQueryOutcome {
  return { ok: false, code, message, records: [], missing_ids: [] };
}

function buildInPlaceholders(count: number): string {
  return new Array<string>(count).fill('?').join(', ');
}

// ============================================================
// 记忆 ID 游标（settings 表标志位）
// ============================================================

function readMaxMemoryId(db: Database.Database): number {
  const row = db.prepare('SELECT MAX(id) AS max_id FROM memories').get() as { max_id: number | null };
  return typeof row.max_id === 'number' && Number.isFinite(row.max_id) ? row.max_id : 0;
}

/**
 * 读取记忆 ID 游标（settings 表 memoryIdCursor 键，值为 JSON 数字）。
 * 键不存在或值非法时回落初始值 0；分配起点由 allocateMemoryIds 与库内最大ID取大值兜底，不会撞主键。
 */
export function readMemoryIdCursor(db: Database.Database = getDb()): number {
  const row = db
    .prepare('SELECT value_json FROM settings WHERE key = ?')
    .get(MEMORY_ID_CURSOR_SETTING_KEY) as { value_json?: string } | undefined;
  if (!row || typeof row.value_json !== 'string') {
    return MEMORY_ID_CURSOR_INITIAL;
  }
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  } catch {
    // 游标值非合法 JSON：回落初始值，由主键约束兜底
  }
  return MEMORY_ID_CURSOR_INITIAL;
}

/** 写回记忆 ID 游标（settings 表 INSERT OR REPLACE，值序列化为 JSON 数字） */
export function writeMemoryIdCursor(db: Database.Database, nextCursor: number): void {
  db.prepare(
    `INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
  ).run(MEMORY_ID_CURSOR_SETTING_KEY, JSON.stringify(nextCursor), nowIso());
}

/**
 * 批量预分配连续记忆 ID（一次 IMMEDIATE 事务内完成）。
 *
 * 算法：
 *   ① 读游标：SELECT value_json FROM settings WHERE key='memoryIdCursor'  —— 1 次读
 *   ② 读库内最大ID：SELECT MAX(id) FROM memories —— 1 次读（游标丢失或落后时以库内最大ID为准）
 *   ③ 纯内存计算：起点 = max(游标, 库内最大ID)，ids = [起点+1 … 起点+n]，nextCursor = 起点 + n —— 0 次数据库操作
 *   ④ 写游标：INSERT OR REPLACE INTO settings (key, value_json, updated_at) —— 1 次写
 *
 * 数据库操作次数恒为「2 读 + 1 写」，与批量大小无关：批量 100 条与批量 1 条的操作次数完全相同，
 * 差异仅为返回数组的长度。
 * 唯一性：BEGIN IMMEDIATE 在事务开始即取写锁，游标「读-改-写」不会被并发写者插入；
 * 加上 memories.id 主键约束，构成唯一性双保险；起点恒大于库内现有ID与历史游标，删除后不复用。
 */
export function allocateMemoryIds(count: number): number[] {
  if (!Number.isInteger(count) || count <= 0) {
    return [];
  }
  const db = getDb();
  const allocate = db.transaction((size: number): number[] => {
    const cursor = Math.max(readMemoryIdCursor(db), readMaxMemoryId(db));
    writeMemoryIdCursor(db, cursor + size);
    return Array.from({ length: size }, (_, index) => cursor + index + 1);
  });
  return allocate.immediate(count);
}

// ============================================================
// 记忆记录（批量，fail-fast）
// ============================================================

/** 记忆元信息（关联强校验与关联项回显共用同一次查询结果） */
interface MemoryMeta {
  type: MemoryType;
  title: string;
  applicable_scenes: string;
}

/** 一次性取回全部指定记忆的元信息（整批只读一次，避免逐条查库） */
function collectMemoryMetaById(ids: readonly number[]): Map<number, MemoryMeta> {
  const map = new Map<number, MemoryMeta>();
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) {
    return map;
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, type, title, applicable_scenes FROM memories WHERE id IN (${buildInPlaceholders(uniqueIds.length)})`,
    )
    .all(...uniqueIds) as Array<{ id: number; type: string; title: string; applicable_scenes: string }>;
  for (const row of rows) {
    if (isMemoryType(row.type)) {
      map.set(row.id, { type: row.type, title: row.title, applicable_scenes: row.applicable_scenes });
    }
  }
  return map;
}

/**
 * 一次性取回「一批记忆」各自的关联记忆项（memory_relations LEFT JOIN memories）。
 * 顺序：memory_id ASC, related_memory_id ASC —— 关联项按被关联记忆ID升序；
 * 目标记忆已不存在时仍保留该关联项（title / applicable_scenes 兜底空串），供调用方标识失效引用。
 * 入参中每个记忆ID都会在返回 Map 中拥有条目（无关联时为空数组）。
 */
function collectRelatedMemoriesByMemoryIds(
  memoryIds: readonly number[],
): Map<number, MemoryRelatedItem[]> {
  const map = new Map<number, MemoryRelatedItem[]>();
  const uniqueIds = Array.from(new Set(memoryIds));
  if (uniqueIds.length === 0) {
    return map;
  }
  for (const memoryId of uniqueIds) {
    map.set(memoryId, []);
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT r.memory_id AS memory_id, r.related_memory_id AS related_id, m.title AS title, m.applicable_scenes AS applicable_scenes
       FROM memory_relations r
       LEFT JOIN memories m ON m.id = r.related_memory_id
       WHERE r.memory_id IN (${buildInPlaceholders(uniqueIds.length)})
       ORDER BY r.memory_id ASC, r.related_memory_id ASC`,
    )
    .all(...uniqueIds) as MemoryRelatedRow[];
  for (const row of rows) {
    const bucket = map.get(row.memory_id);
    if (bucket === undefined) {
      continue;
    }
    bucket.push({
      id: row.related_id,
      title: row.title ?? '',
      applicable_scenes: row.applicable_scenes ?? '',
    });
  }
  return map;
}

/**
 * 批量记录记忆：结构校验（含显式 ID）→ 显式 ID 查重 → 关联强校验 → 确定 ID → 单事务整批写入 → 写读取日志。
 * 任一环节失败则整批不写入（fail-fast），已预分配的 ID 不回收（游标只增不减）。
 */
export function recordMemories(elements: readonly unknown[]): MemoryRecordBatchOutcome {
  if (!Array.isArray(elements)) {
    return failBatch(
      MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
      `参数 memories 必须是数组，实际为 ${describeMemoryValueType(elements)}`,
      -1,
      '',
    );
  }

  // ① 元素结构校验（含显式 ID）
  const inputs: Array<{
    id: number | null;
    type: MemoryType;
    title: string;
    content: string;
    applicable_scenes: string;
    related_ids: number[];
  }> = [];
  const explicitIdPositions = new Map<number, number>();
  for (let index = 0; index < elements.length; index += 1) {
    const element = elements[index];
    const position = index + 1;
    if (!element || typeof element !== 'object' || Array.isArray(element)) {
      return failBatch(MEMORY_ERR.MEMORY_RECORD_INVALID, `第${position}个元素不是 JSON 对象`, index, '');
    }
    const record = element as Record<string, unknown>;

    let id: number | null = null;
    const rawId = record['id'];
    if (rawId !== undefined) {
      if (typeof rawId !== 'number' || !Number.isInteger(rawId) || rawId <= 0) {
        return failBatch(
          MEMORY_ERR.MEMORY_RECORD_INVALID,
          `第${position}个元素的记忆ID必须是正整数，实际为 ${describeMemoryValueType(rawId)}`,
          index,
          'id',
        );
      }
      const previousPosition = explicitIdPositions.get(rawId);
      if (previousPosition !== undefined) {
        return failBatch(
          MEMORY_ERR.MEMORY_RECORD_INVALID,
          `第${position}个元素的记忆ID ${rawId} 与本批次第${previousPosition}个元素的记忆ID重复`,
          index,
          'id',
        );
      }
      explicitIdPositions.set(rawId, position);
      id = rawId;
    }

    const type = record['type'];
    if (typeof type !== 'string' || type.trim() === '') {
      return failBatch(
        MEMORY_ERR.MEMORY_RECORD_INVALID,
        `第${position}个元素的记忆类型缺失或不是非空字符串`,
        index,
        'type',
      );
    }
    if (!isMemoryType(type)) {
      return failBatch(
        MEMORY_ERR.MEMORY_TYPE_INVALID,
        `第${position}个元素的记忆类型"${type}"非法，允许值：知识、沉淀经验`,
        index,
        'type',
      );
    }

    const title = record['title'];
    if (typeof title !== 'string' || title.trim() === '') {
      return failBatch(
        MEMORY_ERR.MEMORY_RECORD_INVALID,
        `第${position}个元素的记忆标题缺失或不是非空字符串`,
        index,
        'title',
      );
    }

    const content = record['content'];
    if (typeof content !== 'string' || content.trim() === '') {
      return failBatch(
        MEMORY_ERR.MEMORY_RECORD_INVALID,
        `第${position}个元素的记忆内容缺失或不是非空字符串`,
        index,
        'content',
      );
    }

    const applicableScenes = record['applicable_scenes'];
    if (typeof applicableScenes !== 'string' || applicableScenes.trim() === '') {
      return failBatch(
        MEMORY_ERR.MEMORY_RECORD_INVALID,
        `第${position}个元素的适用场景缺失或不是非空字符串`,
        index,
        'applicable_scenes',
      );
    }
    if (applicableScenes.length > APPLICABLE_SCENES_MAX_LENGTH) {
      return failBatch(
        MEMORY_ERR.MEMORY_RECORD_INVALID,
        `第${position}个元素的适用场景长度超过 ${APPLICABLE_SCENES_MAX_LENGTH} 字`,
        index,
        'applicable_scenes',
      );
    }

    const rawRelatedIds = record['related_ids'];
    const relatedIds: number[] = [];
    if (rawRelatedIds !== undefined && rawRelatedIds !== null) {
      if (!Array.isArray(rawRelatedIds)) {
        return failBatch(
          MEMORY_ERR.MEMORY_RECORD_INVALID,
          `第${position}个元素的关联记忆ID既不是数组也不是 null`,
          index,
          'related_ids',
        );
      }
      for (const rawRelatedId of rawRelatedIds) {
        if (typeof rawRelatedId !== 'number' || !Number.isInteger(rawRelatedId) || rawRelatedId <= 0) {
          return failBatch(
            MEMORY_ERR.MEMORY_RECORD_INVALID,
            `第${position}个元素的关联记忆ID必须是正整数，实际为 ${describeMemoryValueType(rawRelatedId)}`,
            index,
            'related_ids',
          );
        }
        relatedIds.push(rawRelatedId);
      }
    }

    inputs.push({ id, type, title, content, applicable_scenes: applicableScenes, related_ids: relatedIds });
  }

  if (inputs.length === 0) {
    // 空批不触盘：不分配 ID、不写库、不写日志
    return { ok: true, code: '', message: '', index: -1, field: '', records: [] };
  }

  // ② 显式 ID 与记忆库现有 ID 查重（整批一次查询）
  const explicitIds = inputs.map((item) => item.id).filter((id): id is number => id !== null);
  if (explicitIds.length > 0) {
    const existingMetaById = collectMemoryMetaById(explicitIds);
    for (let index = 0; index < inputs.length; index += 1) {
      const id = inputs[index].id;
      if (id !== null && existingMetaById.has(id)) {
        return failBatch(
          MEMORY_ERR.MEMORY_RECORD_INVALID,
          `第${index + 1}个元素的记忆ID ${id} 与记忆库中已有记忆ID重复`,
          index,
          'id',
        );
      }
    }
  }

  // ③ 关联强校验（整批 fail-fast）：存在性 + 方向合法性
  const relatedMetaById = collectMemoryMetaById(inputs.flatMap((item) => item.related_ids));
  for (let index = 0; index < inputs.length; index += 1) {
    const item = inputs[index];
    const position = index + 1;
    for (const relatedId of item.related_ids) {
      const targetMeta = relatedMetaById.get(relatedId);
      if (targetMeta === undefined) {
        return failBatch(
          MEMORY_ERR.MEMORY_RELATION_NOT_FOUND,
          `第${position}个元素的关联记忆ID ${relatedId} 不存在：记忆库中无此记忆ID`,
          index,
          'related_ids',
        );
      }
      if (!ALLOWED_RELATION[item.type].includes(targetMeta.type)) {
        return failBatch(
          MEMORY_ERR.MEMORY_RELATION_TYPE_INVALID,
          `第${position}个元素的关联记忆ID ${relatedId} 类型为"${targetMeta.type}"，与"${item.type}"的关联关系不符（允许：知识→知识、沉淀经验→沉淀经验或知识）`,
          index,
          'related_ids',
        );
      }
    }
  }

  // ④ 确定 ID：显式 ID 优先，未给出的元素走批量预分配
  const maxExplicitId = inputs.reduce(
    (max, item) => (item.id !== null && item.id > max ? item.id : max),
    0,
  );
  const missingIdCount = inputs.filter((item) => item.id === null).length;
  if (maxExplicitId > 0 && maxExplicitId >= readMemoryIdCursor()) {
    writeMemoryIdCursor(getDb(), maxExplicitId + 1);
  }
  const allocatedIds = allocateMemoryIds(missingIdCount);
  let allocatedIndex = 0;
  const ids = inputs.map((item) => (item.id === null ? allocatedIds[allocatedIndex++] : item.id));

  // ⑤ 自关联防御：显式 ID 与库内现有 ID 不重复（上方已判），预分配 ID 必然大于游标，
  //    且关联目标必须已存在于库中（否则上方已判不存在），故自关联在当前写入时序下不可达；
  //    此处仅作为 ID 分配或写入时序变更时的兜底闸门。
  for (let index = 0; index < inputs.length; index += 1) {
    if (inputs[index].related_ids.includes(ids[index])) {
      return failBatch(
        MEMORY_ERR.MEMORY_RELATION_SELF_REFERENCE,
        `第${index + 1}个元素（记忆ID ${ids[index]}）的关联记忆ID指向自身，禁止自关联`,
        index,
        'related_ids',
      );
    }
  }

  // ⑥ 单事务整批写入：记忆行与其关联行在同一事务内落库；同一 now 同时写入 created_at 与 last_queried_at（新增即活跃）
  const now = formatCurrentDateTime(new Date());
  let records: MemoryRecordView[];
  try {
    // prepare 纳入 try：库不可用或表结构异常导致的 prepare 期错误同样转换为 MEMORY_PERSIST_FAILED，不再向上抛出
    const db = getDb();
    const insertMemory = db.prepare(`
      INSERT INTO memories (id, type, title, content, applicable_scenes, created_at, last_queried_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRelation = db.prepare(`
      INSERT INTO memory_relations (memory_id, related_memory_id, created_at)
      VALUES (?, ?, ?)
    `);
    const insertBatch = db.transaction((): MemoryRecordView[] => {
      const created: MemoryRecordView[] = [];
      for (let index = 0; index < inputs.length; index += 1) {
        const input = inputs[index];
        const id = ids[index];
        insertMemory.run(
          id,
          input.type,
          input.title,
          input.content,
          input.applicable_scenes,
          now,
          now,
        );
        const relatedMemories: MemoryRelatedItem[] = [];
        for (const relatedId of input.related_ids) {
          insertRelation.run(id, relatedId, now);
          const meta = relatedMetaById.get(relatedId);
          relatedMemories.push({
            id: relatedId,
            title: meta?.title ?? '',
            applicable_scenes: meta?.applicable_scenes ?? '',
          });
        }
        created.push({
          id,
          type: input.type,
          title: input.title,
          content: input.content,
          applicable_scenes: input.applicable_scenes,
          related_memories: relatedMemories,
          created_at: now,
        });
      }
      return created;
    });
    records = insertBatch();
  } catch (error) {
    return failBatch(MEMORY_ERR.MEMORY_PERSIST_FAILED, `记忆写入数据库失败：${ensureErrorMessage(error)}`, -1, '');
  }

  const logResult = appendMemoryReadLog(records, now);
  if (!logResult.ok) {
    console.warn(`[Memory] 记忆读取日志写入失败（本次新增记忆可能未进入日志留痕）：${logResult.message}`);
  }
  return { ok: true, code: '', message: '', index: -1, field: '', records };
}

// ============================================================
// 记忆查询
// ============================================================

/** 批量更新最近查询时间：一条 UPDATE ... WHERE id IN (...)，单语句原子 */
function updateLastQueriedAt(ids: readonly number[], readAt: string): void {
  if (ids.length === 0) {
    return;
  }
  const db = getDb();
  db.prepare(`UPDATE memories SET last_queried_at = ? WHERE id IN (${buildInPlaceholders(ids.length)})`).run(
    readAt,
    ...ids,
  );
}

/** 读取视图投影：关联记忆项由关联表批量取回，按被关联记忆ID升序 */
function toViews(
  rows: readonly MemoryRow[],
  relatedByMemoryId: ReadonlyMap<number, MemoryRelatedItem[]>,
): MemoryRecordView[] {
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    title: row.title,
    content: row.content,
    applicable_scenes: row.applicable_scenes,
    related_memories: relatedByMemoryId.get(row.id) ?? [],
    created_at: row.created_at,
  }));
}

/** 查询收口：命中才写日志、才更新最近查询时间；未命中视为记忆失效（不写日志、不更新任何字段） */
function finishQuery(rows: readonly MemoryRow[], missingIds: readonly number[]): MemoryQueryOutcome {
  if (rows.length === 0) {
    return { ok: true, code: '', message: '', records: [], missing_ids: [...missingIds] };
  }
  const readAt = formatCurrentDateTime(new Date());
  // ① 查询记录 JSONL：留痕，写失败不改变查询结果
  const logResult = appendMemoryReadLog(rows, readAt);
  if (!logResult.ok) {
    console.warn(`[Memory] 记忆读取日志写入失败（本次查询未留痕）：${logResult.message}`);
  }
  // ② 批量更新最近查询时间（与查询不在同一事务：查询为只读 SELECT，此处为独立单语句写）
  try {
    updateLastQueriedAt(
      rows.map((row) => row.id),
      readAt,
    );
  } catch (error) {
    return failQuery(MEMORY_ERR.MEMORY_PERSIST_FAILED, `更新最近查询时间失败：${ensureErrorMessage(error)}`);
  }
  return {
    ok: true,
    code: '',
    message: '',
    records: toViews(rows, collectRelatedMemoriesByMemoryIds(rows.map((row) => row.id))),
    missing_ids: [...missingIds],
  };
}

/** 按记忆ID 查询：结果严格按入参顺序返回，重复 ID 只保留首次，未命中 ID 计入 missing_ids */
export function queryMemoriesByIds(ids: readonly number[]): MemoryQueryOutcome {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) {
    return { ok: true, code: '', message: '', records: [], missing_ids: [] };
  }
  if (uniqueIds.length > MAX_MEMORY_QUERY_RESULTS) {
    return failQuery(
      MEMORY_ERR.MEMORY_QUERY_LIMIT_EXCEEDED,
      `单次查询的记忆ID数量不得超过 ${MAX_MEMORY_QUERY_RESULTS}，实际为 ${uniqueIds.length}`,
    );
  }
  const db = getDb();
  let rows: MemoryRow[];
  try {
    rows = db
      .prepare(
        `SELECT id, type, title, content, applicable_scenes, created_at
         FROM memories WHERE id IN (${buildInPlaceholders(uniqueIds.length)})`,
      )
      .all(...uniqueIds) as MemoryRow[];
  } catch (error) {
    return failQuery(MEMORY_ERR.MEMORY_PERSIST_FAILED, `记忆查询失败：${ensureErrorMessage(error)}`);
  }
  const rowById = new Map(rows.map((row) => [row.id, row] as const));
  const ordered = uniqueIds.map((id) => rowById.get(id)).filter((row): row is MemoryRow => row !== undefined);
  const missingIds = uniqueIds.filter((id) => !rowById.has(id));
  return finishQuery(ordered, missingIds);
}

/** 按创建时间闭区间查询：[startTime, endTime]，空串表示该端不设边界；结果按 created_at 升序 */
export function queryMemoriesByTimeRange(startTime: string, endTime: string): MemoryQueryOutcome {
  const conditions: string[] = [];
  const args: string[] = [];
  if (startTime !== '') {
    conditions.push('created_at >= ?');
    args.push(startTime);
  }
  if (endTime !== '') {
    conditions.push('created_at <= ?');
    args.push(endTime);
  }
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const db = getDb();
  let rows: MemoryRow[];
  try {
    rows = db
      .prepare(
        `SELECT id, type, title, content, applicable_scenes, created_at
         FROM memories
         ${whereSql}
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...args) as MemoryRow[];
  } catch (error) {
    return failQuery(MEMORY_ERR.MEMORY_PERSIST_FAILED, `记忆查询失败：${ensureErrorMessage(error)}`);
  }
  return finishQuery(rows, []);
}

/** 管理列表默认每页条数 */
export const MEMORY_ADMIN_DEFAULT_PAGE_SIZE = 20;

/** 管理列表单页条数上限（防止一次拉取过多长文本） */
export const MEMORY_ADMIN_MAX_PAGE_SIZE = 100;

/** 记忆列表行（memories 表直读；type 受 CHECK 约束保护，投影前按 MemoryType 断言） */
interface MemoryAdminRow {
  id: number;
  type: string;
  title: string;
  content: string;
  applicable_scenes: string;
  created_at: string;
}

/** LIKE 关键字转义（配合 SQL 侧 ESCAPE '\\'，避免用户输入的 % 与 _ 被当通配符） */
function escapeMemoryLikeKeyword(keyword: string): string {
  return keyword.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** 读取视图投影：关联记忆项由关联表批量取回（与仓储 toViews 同口径） */
function toMemoryAdminViews(rows: readonly MemoryAdminRow[]): MemoryRecordView[] {
  const relatedByMemoryId = collectRelatedMemoriesByMemoryIds(rows.map((row) => row.id));
  return rows.map((row) => {
    const type = row.type as MemoryType;
    return {
      id: row.id,
      type,
      title: row.title,
      content: row.content,
      applicable_scenes: row.applicable_scenes,
      related_memories: relatedByMemoryId.get(row.id) ?? [],
      created_at: row.created_at,
    };
  });
}

/**
 * 记忆列表只读查询（管理界面专用）。
 * 排序键 created_at（录入时间），默认按创建时间倒序；sortDirection 仅控制升/降序方向。
 */
export function listMemoriesForAdmin(params: MemoryListParams): MemoryListResult {
  const page = Number.isInteger(params.page) && (params.page as number) > 0
    ? (params.page as number)
    : 1;
  const pageSize = Number.isInteger(params.pageSize)
    ? Math.min(Math.max(params.pageSize as number, 1), MEMORY_ADMIN_MAX_PAGE_SIZE)
    : MEMORY_ADMIN_DEFAULT_PAGE_SIZE;
  const type = isMemoryType(params.type ?? '') ? params.type : undefined;
  const keyword = typeof params.keyword === 'string' ? params.keyword.trim() : '';
  const startTime = typeof params.startTime === 'string' ? params.startTime.trim() : '';
  const endTime = typeof params.endTime === 'string' ? params.endTime.trim() : '';
  const orderDirection = params.sortDirection === 'asc' ? 'ASC' : 'DESC';

  const whereClauses: string[] = [];
  const args: unknown[] = [];
  if (type) {
    whereClauses.push('type = ?');
    args.push(type);
  }
  if (keyword) {
    whereClauses.push("(CAST(id AS TEXT) = ? OR title LIKE ? ESCAPE '\\')");
    args.push(keyword, `%${escapeMemoryLikeKeyword(keyword)}%`);
  }
  if (startTime) {
    whereClauses.push('created_at >= ?');
    args.push(startTime);
  }
  if (endTime) {
    whereClauses.push('created_at <= ?');
    args.push(endTime);
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const db = getDb();
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS count FROM memories ${whereSql}`)
    .get(...args) as { count: number };
  const rows = db
    .prepare(
      `SELECT id, type, title, content, applicable_scenes, created_at
       FROM memories ${whereSql}
       ORDER BY created_at ${orderDirection}, id ${orderDirection}
       LIMIT ? OFFSET ?`,
    )
    .all(...args, pageSize, (page - 1) * pageSize) as MemoryAdminRow[];

  return {
    ok: true,
    code: '',
    message: '',
    records: toMemoryAdminViews(rows),
    total: totalRow.count,
    page,
    pageSize,
  };
}

/**
 * 删除前引用预览：统计删除前引用了目标记忆、且删除后仍存在的其它记忆ID；
 * 这些引用方与被删记忆的关联记录会随删除一并清理。
 * 与仓储 deleteMemories 的 referenced_by 同口径（同批被删的引用方不纳入）。
 */
export function collectMemoryReferences(ids: readonly number[]): MemoryReferenceItem[] {
  const uniqueIds = Array.from(new Set(ids));
  const db = getDb();
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const existingRows = uniqueIds.length > 0
    ? db.prepare(`SELECT id FROM memories WHERE id IN (${placeholders})`).all(...uniqueIds) as Array<{ id: number }>
    : [];
  const existingIds = new Set(existingRows.map((row) => row.id));
  const targetIdSet = new Set(uniqueIds);
  const items: MemoryReferenceItem[] = uniqueIds.map((id) => ({
    id,
    exists: existingIds.has(id),
    referencedBy: [],
  }));
  const itemById = new Map(items.map((item) => [item.id, item] as const));
  const relationRows = uniqueIds.length > 0
    ? db
        .prepare(
          `SELECT memory_id, related_memory_id FROM memory_relations WHERE related_memory_id IN (${placeholders})`,
        )
        .all(...uniqueIds) as Array<{ memory_id: number; related_memory_id: number }>
    : [];
  for (const row of relationRows) {
    if (targetIdSet.has(row.memory_id)) {
      continue;
    }
    const item = itemById.get(row.related_memory_id);
    if (item && !item.referencedBy.includes(row.memory_id)) {
      item.referencedBy.push(row.memory_id);
    }
  }
  return items;
}

// ============================================================
// 活跃记忆（注入编排者提示词）
// ============================================================

/**
 * 活跃记忆：按「最近查询时间」降序取前 limit 条；last_queried_at 为空时用 created_at 兜底。
 * 排序键 COALESCE(last_queried_at, created_at) 与索引 idx_memories_active 的表达式一致。
 */
export function listActiveMemories(limit: number = ACTIVE_MEMORY_LIMIT): ActiveMemoryEntry[] {
  const db = getDb();
  let rows: MemoryRow[];
  try {
    rows = db
      .prepare(
        `SELECT id, type, title, content, applicable_scenes, created_at
         FROM memories
         ORDER BY COALESCE(last_queried_at, created_at) DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as MemoryRow[];
  } catch {
    // 读取失败时活跃记忆块退化为空集合，不影响编排者主流程
    return [];
  }
  const relatedByMemoryId = collectRelatedMemoriesByMemoryIds(rows.map((row) => row.id));
  return rows.map((row) => ({
    id: row.id,
    // type 取值受 memories 表 CHECK 约束保护，此处直取
    type: row.type as MemoryType,
    title: row.title,
    content: row.content,
    applicable_scenes: row.applicable_scenes,
    related_memories: relatedByMemoryId.get(row.id) ?? [],
    created_at: row.created_at,
  }));
}

// ============================================================
// 记忆删除（物理删除；关联记录在同一事务内一并清理）
// ============================================================

/**
 * 删除记忆：物理 DELETE；同一事务内一并清理 memory_relations 中该记忆作为来源（memory_id）
 * 与作为目标（related_memory_id）的全部关联记录，不删除任何其它 memories 行。
 * referenced_by 在删除前统计，回显删除前引用了该记忆的其它记忆ID
 * （其与被删记忆的关联记录随删除一并清理）；同批被删的引用方不纳入。
 */
export function deleteMemories(ids: readonly number[]): MemoryDeleteOutcome {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) {
    return { ok: true, code: '', message: '', items: [], deletedIds: [] };
  }
  const db = getDb();
  const placeholders = buildInPlaceholders(uniqueIds.length);
  const remove = db.transaction((): MemoryDeleteOutcome => {
    const existingRows = db
      .prepare(`SELECT id FROM memories WHERE id IN (${placeholders})`)
      .all(...uniqueIds) as Array<{ id: number }>;
    const existingIds = new Set(existingRows.map((row) => row.id));
    const targetIdSet = new Set(uniqueIds);

    const referencedBy = new Map<number, number[]>();
    for (const id of uniqueIds) {
      referencedBy.set(id, []);
    }
    const relationRows = db
      .prepare(
        `SELECT memory_id, related_memory_id FROM memory_relations WHERE related_memory_id IN (${placeholders})`,
      )
      .all(...uniqueIds) as Array<{ memory_id: number; related_memory_id: number }>;
    for (const row of relationRows) {
      if (targetIdSet.has(row.memory_id)) {
        continue;
      }
      const bucket = referencedBy.get(row.related_memory_id);
      if (bucket !== undefined && !bucket.includes(row.memory_id)) {
        bucket.push(row.memory_id);
      }
    }

    // 同一事务内清理被删记忆作为来源（memory_id）与作为目标（related_memory_id）的全部关联记录
    db.prepare(
      `DELETE FROM memory_relations WHERE memory_id IN (${placeholders}) OR related_memory_id IN (${placeholders})`,
    ).run(...uniqueIds, ...uniqueIds);
    db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...uniqueIds);

    return {
      ok: true,
      code: '',
      message: '',
      items: uniqueIds.map((id) => ({
        id,
        deleted: existingIds.has(id),
        referenced_by: referencedBy.get(id) ?? [],
      })),
      deletedIds: uniqueIds.filter((id) => existingIds.has(id)),
    };
  });

  try {
    return remove();
  } catch (error) {
    return {
      ok: false,
      code: MEMORY_ERR.MEMORY_PERSIST_FAILED,
      message: `记忆删除失败：${ensureErrorMessage(error)}`,
      items: [],
      deletedIds: [],
    };
  }
}

// ============================================================
// 查询记录 JSONL（按读取日分文件，纯追加）
// ============================================================

/**
 * 查询记录日志：目录 resolveMemoryReadLogDir()，文件名 memory-read-YYYY-MM-DD.jsonl（按读取日分文件），
 * 每行 {"id":<记忆ID>,"readAt":"YYYY-MM-DD HH:mm:ss"}（键序固定），纯追加、永不覆盖。
 * 空批不触盘；写失败不抛错，由调用方决定是否降级。
 */
export function appendMemoryReadLog(
  records: ReadonlyArray<Pick<MemoryRecord, 'id'>>,
  readAt: string,
): { ok: boolean; message: string } {
  if (records.length === 0) {
    return { ok: true, message: '' };
  }
  const logDir = resolveMemoryReadLogDir();
  const filePath = path.join(logDir, `${MEMORY_READ_LOG_FILE_PREFIX}${readAt.slice(0, 10)}.jsonl`);
  const text = records.map((record) => `${JSON.stringify({ id: record.id, readAt })}\n`).join('');
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(filePath, text, 'utf8');
  } catch (error) {
    return { ok: false, message: ensureErrorMessage(error) };
  }
  return { ok: true, message: '' };
}
