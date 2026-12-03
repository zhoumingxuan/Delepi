import { DbService } from './db-service';

import { toErrorMessage } from '../../common/until';
import type { DbResult } from '../../common/types/db-result';
import type { Memory } from '../../models/memory';
import type { MemoryRelation } from '../../models/memory-relation';
import {
  MEMORY_RELATION_ALLOWED_TARGETS,
  MEMORY_TYPE_EXPERIENCE,
  MEMORY_TYPE_KNOWLEDGE,
} from '../../constants/db-domain';
import {
  DB_RESULT_CODE_CONFLICT,
  DB_RESULT_CODE_DB_UNAVAILABLE,
  DB_RESULT_CODE_INVALID_ARGUMENT,
  DB_RESULT_CODE_NOT_FOUND,
  DB_RESULT_CODE_READ_FAILED,
  DB_RESULT_CODE_WRITE_FAILED,
  DB_RESULT_MESSAGE_DB_UNAVAILABLE,
} from '../../constants/db-result-code';
import {
  DB_MESSAGE_MEMORY_ID_INVALID,
  DB_MESSAGE_MEMORY_RELATION_ID_INVALID,
} from '../../constants/db-message';

/** 记忆批量写入条目：字段取自记忆实体，创建时间与最近查询时间由写入流程填充。 */
export type MemoryRecord = Omit<Memory, 'id' | 'created_at' | 'last_queried_at'> & {
  /** 记忆 id，缺省时按当前最大 id 递增分配。 */
  id?: number;
  /** 关联的记忆 id 集合，目标记忆必须已存在。 */
  related_ids?: readonly number[];
};

/** 记忆列表查询结果。 */
export type MemoryListResult = {
  /** 当前页记录。 */
  records: Memory[];
  /** 命中总条数。 */
  total: number;
  /** 当前页码。 */
  page: number;
  /** 单页条数。 */
  page_size: number;
};

/** 记忆删除条目。 */
export type MemoryDeleteItem = {
  /** 记忆 id。 */
  id: number;
  /** 该 id 是否实际删除。 */
  deleted: boolean;
  /** 删除前引用了该记忆的其它记忆 id 集合。 */
  referenced_by: number[];
};

/** 记忆删除结果。 */
export type MemoryDeleteOutcome = {
  /** 逐 id 的删除条目。 */
  items: MemoryDeleteItem[];
  /** 实际删除的记忆 id 集合。 */
  deleted_ids: number[];
};

/** 记忆 id、类型与标题的只读投影。 */
type MemoryMeta = Pick<Memory, 'id' | 'type' | 'title'>;

/** 记忆写入的归一化中间结构。 */
type NormalizedRecord = {
  /** 显式指定的记忆 id，缺省为 null。 */
  explicit_id: number | null;
  /** 记忆类型。 */
  type: Memory['type'];
  /** 记忆标题。 */
  title: string;
  /** 记忆正文。 */
  content: string;
  /** 适用场景。 */
  applicable_scenes: string;
  /** 去重后的关联记忆 id。 */
  related_ids: number[];
};

/** 列表默认单页条数。 */
const DEFAULT_PAGE_SIZE = 20;

/** 列表单页条数上限。 */
const MAX_PAGE_SIZE = 100;

/** 活跃记忆默认条数。 */
const DEFAULT_ACTIVE_LIMIT = 20;

/** 记忆域数据库服务：记忆记录与其关联关系。 */
export class MemoryService extends DbService
{
  /** 返回该服务的名称标识。 */
  public getServiceName(): string
  {
    return 'MemoryService';
  }

  /** 按记忆 id 读取单条记忆，不存在时返回 null。 */
  public getMemory(memoryId: number): DbResult<Memory | null>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, null);
    }
    if (!Number.isInteger(memoryId))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_MEMORY_ID_INVALID, null);
    }
    try
    {
      const row = db.prepare(`
        SELECT id, type, title, content, applicable_scenes, created_at, last_queried_at
        FROM memories
        WHERE id = ?
      `).get(memoryId) as Memory | undefined;
      return this.ok(row ?? null);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), null);
    }
  }

  /** 按记忆 id 集合读取记忆，结果按入参顺序返回且重复 id 只保留首次。 */
  public listMemoriesByIds(ids: readonly number[]): DbResult<Memory[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    const uniqueIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id))));
    if (uniqueIds.length === 0)
    {
      return this.ok([]);
    }
    try
    {
      const rows = db.prepare(`
        SELECT id, type, title, content, applicable_scenes, created_at, last_queried_at
        FROM memories
        WHERE id IN (${this.buildPlaceholders(uniqueIds.length)})
      `).all(...uniqueIds) as Memory[];
      const rowById = new Map(rows.map((row) => [row.id, row] as const));
      const ordered: Memory[] = [];
      for (const id of uniqueIds)
      {
        const row = rowById.get(id);
        if (row)
        {
          ordered.push(row);
        }
      }
      return this.ok(ordered);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 按创建时间闭区间读取记忆，端点为空串表示该端不设边界。 */
  public listMemoriesByTimeRange(startTime: string, endTime: string): DbResult<Memory[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    const conditions: string[] = [];
    const params: string[] = [];
    if (startTime !== '')
    {
      conditions.push('created_at >= ?');
      params.push(startTime);
    }
    if (endTime !== '')
    {
      conditions.push('created_at <= ?');
      params.push(endTime);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    try
    {
      const rows = db.prepare(`
        SELECT id, type, title, content, applicable_scenes, created_at, last_queried_at
        FROM memories
        ${whereSql}
        ORDER BY created_at ASC, id ASC
      `).all(...params) as Memory[];
      return this.ok(rows);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 读取活跃记忆：按最近查询时间降序，空值回落创建时间。 */
  public listActiveMemories(limit: number = DEFAULT_ACTIVE_LIMIT): DbResult<Memory[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    if (!Number.isInteger(limit) || limit <= 0)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '活跃记忆条数必须是正整数', []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT id, type, title, content, applicable_scenes, created_at, last_queried_at
        FROM memories
        ORDER BY COALESCE(last_queried_at, created_at) DESC, id DESC
        LIMIT ?
      `).all(limit) as Memory[];
      return this.ok(rows);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 分页查询记忆列表，支持类型、关键字与创建时间范围过滤。 */
  public listMemories(
    page: number = 1,
    pageSize: number = DEFAULT_PAGE_SIZE,
    type: Memory['type'] | null = null,
    keyword: string = '',
    startTime: string = '',
    endTime: string = '',
    ascending: boolean = false,
  ): DbResult<MemoryListResult>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, {
        records: [],
        total: 0,
        page: 1,
        page_size: DEFAULT_PAGE_SIZE,
      });
    }
    const currentPage = Number.isInteger(page) && page > 0 ? page : 1;
    const effectivePageSize = Number.isInteger(pageSize)
      ? Math.min(Math.max(pageSize, 1), MAX_PAGE_SIZE)
      : DEFAULT_PAGE_SIZE;
    const keywordText = keyword.trim();
    const startText = startTime.trim();
    const endText = endTime.trim();
    const direction = ascending === true ? 'ASC' : 'DESC';

    const conditions: string[] = [];
    const values: Array<string | number> = [];
    if (this.isMemoryTypeValue(type))
    {
      conditions.push('type = ?');
      values.push(type);
    }
    if (keywordText)
    {
      conditions.push("(CAST(id AS TEXT) = ? OR title LIKE ? ESCAPE '\\')");
      values.push(keywordText, `%${this.escapeLikePattern(keywordText)}%`);
    }
    if (startText)
    {
      conditions.push('created_at >= ?');
      values.push(startText);
    }
    if (endText)
    {
      conditions.push('created_at <= ?');
      values.push(endText);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    try
    {
      const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM memories ${whereSql}`).get(...values) as {
        total: number;
      };
      const rows = db.prepare(`
        SELECT id, type, title, content, applicable_scenes, created_at, last_queried_at
        FROM memories
        ${whereSql}
        ORDER BY created_at ${direction}, id ${direction}
        LIMIT ? OFFSET ?
      `).all(...values, effectivePageSize, (currentPage - 1) * effectivePageSize) as Memory[];
      return this.ok({
        records: rows,
        total: totalRow.total,
        page: currentPage,
        page_size: effectivePageSize,
      });
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), {
        records: [],
        total: 0,
        page: currentPage,
        page_size: effectivePageSize,
      });
    }
  }

  /** 批量写入记忆及其关联关系：单事务内分配 id 并校验关联，任一环节失败整批不写入。 */
  public recordMemories(inputs: readonly MemoryRecord[]): DbResult<Memory[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    if (inputs.length === 0)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '记忆批量写入入参不能为空', []);
    }

    const normalized: NormalizedRecord[] = [];
    for (let index = 0; index < inputs.length; index += 1)
    {
      const input = inputs[index];
      if (!this.isMemoryTypeValue(input.type))
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, `第 ${index + 1} 条记忆的类型取值非法`, []);
      }
      if (typeof input.title !== 'string' || !input.title.trim())
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, `第 ${index + 1} 条记忆的标题不能为空`, []);
      }
      if (typeof input.content !== 'string' || typeof input.applicable_scenes !== 'string')
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, `第 ${index + 1} 条记忆的正文与适用场景必须是文本`, []);
      }
      if (!input.applicable_scenes.trim())
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, `第 ${index + 1} 条记忆的适用场景不能为空`, []);
      }
      const relatedIds = this.normalizeRelatedIds(input.related_ids);
      if (relatedIds === null)
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, `第 ${index + 1} 条记忆的关联 id 必须是整数数组`, []);
      }
      let explicitId: number | null = null;
      if (input.id !== undefined && input.id !== null)
      {
        if (typeof input.id !== 'number' || !Number.isInteger(input.id))
        {
          return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, `第 ${index + 1} 条记忆的 id 必须是整数`, []);
        }
        explicitId = input.id;
      }
      normalized.push({
        explicit_id: explicitId,
        type: input.type,
        title: input.title.trim(),
        content: input.content,
        applicable_scenes: input.applicable_scenes,
        related_ids: relatedIds,
      });
    }

    const relatedIdSet = new Set<number>();
    for (const record of normalized)
    {
      for (const relatedId of record.related_ids)
      {
        relatedIdSet.add(relatedId);
      }
    }

    let conflict = false;
    let targetMissing = false;
    let relationInvalid = false;
    try
    {
      const write = db.transaction((): Memory[] =>
      {
        const maxRow = db.prepare('SELECT MAX(id) AS max_id FROM memories').get() as { max_id: number | null };
        let nextId = typeof maxRow.max_id === 'number' ? maxRow.max_id + 1 : 1;

        const metaById = new Map<number, MemoryMeta>();
        if (relatedIdSet.size > 0)
        {
          const relatedList = Array.from(relatedIdSet);
          const metaRows = db.prepare(`
            SELECT id, type, title FROM memories WHERE id IN (${this.buildPlaceholders(relatedList.length)})
          `).all(...relatedList) as MemoryMeta[];
          for (const metaRow of metaRows)
          {
            metaById.set(metaRow.id, metaRow);
          }
        }

        const now = new Date().toISOString();
        const records: Memory[] = [];
        const assignedIds: number[] = [];
        for (let index = 0; index < normalized.length; index += 1)
        {
          const record = normalized[index];
          const id = record.explicit_id === null ? nextId : record.explicit_id;
          if (record.explicit_id === null)
          {
            nextId += 1;
          }
          const exists = db.prepare('SELECT 1 AS hit FROM memories WHERE id = ? LIMIT 1').get(id);
          if (assignedIds.includes(id) || exists)
          {
            conflict = true;
            throw new Error(`记忆 id ${id} 已存在`);
          }
          assignedIds.push(id);

          for (const relatedId of record.related_ids)
          {
            if (relatedId === id)
            {
              relationInvalid = true;
              throw new Error(`记忆 id ${id} 的关联目标指向自身`);
            }
            const targetMeta = metaById.get(relatedId);
            if (!targetMeta)
            {
              targetMissing = true;
              throw new Error(`第 ${index + 1} 条记忆的关联目标 ${relatedId} 不存在`);
            }
            const allowedTargets = MEMORY_RELATION_ALLOWED_TARGETS[record.type] ?? [];
            if (!allowedTargets.includes(targetMeta.type))
            {
              relationInvalid = true;
              throw new Error(`第 ${index + 1} 条记忆不允许关联类型为「${targetMeta.type}」的记忆`);
            }
          }

          db.prepare(`
            INSERT INTO memories (id, type, title, content, applicable_scenes, created_at, last_queried_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(id, record.type, record.title, record.content, record.applicable_scenes, now, now);
          const insertRelation = db.prepare(`
            INSERT INTO memory_relations (memory_id, related_memory_id, created_at)
            VALUES (?, ?, ?)
          `);
          for (const relatedId of record.related_ids)
          {
            insertRelation.run(id, relatedId, now);
          }
          records.push({
            id,
            type: record.type,
            title: record.title,
            content: record.content,
            applicable_scenes: record.applicable_scenes,
            created_at: now,
            last_queried_at: now,
          });
        }
        return records;
      });
      return this.ok(write.immediate());
    }
    catch (error)
    {
      if (conflict)
      {
        return this.fail(DB_RESULT_CODE_CONFLICT, toErrorMessage(error), []);
      }
      if (targetMissing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, toErrorMessage(error), []);
      }
      if (relationInvalid)
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, toErrorMessage(error), []);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), []);
    }
  }

  /** 删除记忆：同一事务内清理该记忆作为来源与目标的全部关联记录。 */
  public deleteMemories(ids: readonly number[]): DbResult<MemoryDeleteOutcome>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, {
        items: [],
        deleted_ids: [],
      });
    }
    const uniqueIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id))));
    if (uniqueIds.length === 0)
    {
      return this.ok({ items: [], deleted_ids: [] });
    }
    try
    {
      const placeholders = this.buildPlaceholders(uniqueIds.length);
      const remove = db.transaction((): MemoryDeleteOutcome =>
      {
        const existingRows = db
          .prepare(`SELECT id FROM memories WHERE id IN (${placeholders})`)
          .all(...uniqueIds) as Array<{ id: number }>;
        const existingIds = new Set(existingRows.map((row) => row.id));
        const targetIds = new Set(uniqueIds);

        const referencedBy = new Map<number, number[]>();
        for (const id of uniqueIds)
        {
          referencedBy.set(id, []);
        }
        const relationRows = db
          .prepare(`SELECT memory_id, related_memory_id FROM memory_relations WHERE related_memory_id IN (${placeholders})`)
          .all(...uniqueIds) as Array<{ memory_id: number; related_memory_id: number }>;
        for (const row of relationRows)
        {
          if (targetIds.has(row.memory_id))
          {
            continue;
          }
          const bucket = referencedBy.get(row.related_memory_id);
          if (bucket && !bucket.includes(row.memory_id))
          {
            bucket.push(row.memory_id);
          }
        }

        db.prepare(`
          DELETE FROM memory_relations
          WHERE memory_id IN (${placeholders}) OR related_memory_id IN (${placeholders})
        `).run(...uniqueIds, ...uniqueIds);
        db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...uniqueIds);

        return {
          items: uniqueIds.map((id) => ({
            id,
            deleted: existingIds.has(id),
            referenced_by: referencedBy.get(id) ?? [],
          })),
          deleted_ids: uniqueIds.filter((id) => existingIds.has(id)),
        };
      });
      return this.ok(remove.immediate());
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), { items: [], deleted_ids: [] });
    }
  }

  /** 新增单条记忆关联，关联已存在时返回 false。 */
  public addRelation(memoryId: number, relatedMemoryId: number): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!Number.isInteger(memoryId) || !Number.isInteger(relatedMemoryId))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_MEMORY_RELATION_ID_INVALID, false);
    }
    if (memoryId === relatedMemoryId)
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, '禁止把记忆关联到自身', false);
    }
    let sourceMissing = false;
    let targetMissing = false;
    let relationInvalid = false;
    try
    {
      const write = db.transaction((): number =>
      {
        const rows = db.prepare(`
          SELECT id, type, title FROM memories WHERE id IN (?, ?)
        `).all(memoryId, relatedMemoryId) as MemoryMeta[];
        const sourceMeta = rows.find((row) => row.id === memoryId);
        const targetMeta = rows.find((row) => row.id === relatedMemoryId);
        if (!sourceMeta)
        {
          sourceMissing = true;
          throw new Error(`记忆 ${memoryId} 不存在`);
        }
        if (!targetMeta)
        {
          targetMissing = true;
          throw new Error(`关联记忆 ${relatedMemoryId} 不存在`);
        }
        const allowedTargets = MEMORY_RELATION_ALLOWED_TARGETS[sourceMeta.type] ?? [];
        if (!allowedTargets.includes(targetMeta.type))
        {
          relationInvalid = true;
          throw new Error(`类型「${sourceMeta.type}」的记忆不允许关联类型「${targetMeta.type}」的记忆`);
        }
        const result = db.prepare(`
          INSERT INTO memory_relations (memory_id, related_memory_id, created_at)
          VALUES (?, ?, ?)
          ON CONFLICT(memory_id, related_memory_id) DO NOTHING
        `).run(memoryId, relatedMemoryId, new Date().toISOString());
        return result.changes;
      });
      return this.ok(write.immediate() > 0);
    }
    catch (error)
    {
      if (sourceMissing || targetMissing)
      {
        return this.fail(DB_RESULT_CODE_NOT_FOUND, toErrorMessage(error), false);
      }
      if (relationInvalid)
      {
        return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, toErrorMessage(error), false);
      }
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 删除单条记忆关联，关联不存在时返回 false。 */
  public removeRelation(memoryId: number, relatedMemoryId: number): DbResult<boolean>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, false);
    }
    if (!Number.isInteger(memoryId) || !Number.isInteger(relatedMemoryId))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_MEMORY_RELATION_ID_INVALID, false);
    }
    try
    {
      const result = db
        .prepare('DELETE FROM memory_relations WHERE memory_id = ? AND related_memory_id = ?')
        .run(memoryId, relatedMemoryId);
      return this.ok(result.changes > 0);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), false);
    }
  }

  /** 列出指定记忆的全部关联记录，按被关联记忆 id 升序排列。 */
  public listRelations(memoryId: number): DbResult<MemoryRelation[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    if (!Number.isInteger(memoryId))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_MEMORY_ID_INVALID, []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT memory_id, related_memory_id, created_at
        FROM memory_relations
        WHERE memory_id = ?
        ORDER BY related_memory_id ASC
      `).all(memoryId) as MemoryRelation[];
      return this.ok(rows);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 列出指定记忆关联到的记忆实体，按被关联记忆 id 升序排列。 */
  public listRelatedMemories(memoryId: number): DbResult<Memory[]>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, []);
    }
    if (!Number.isInteger(memoryId))
    {
      return this.fail(DB_RESULT_CODE_INVALID_ARGUMENT, DB_MESSAGE_MEMORY_ID_INVALID, []);
    }
    try
    {
      const rows = db.prepare(`
        SELECT m.id AS id, m.type AS type, m.title AS title, m.content AS content,
               m.applicable_scenes AS applicable_scenes, m.created_at AS created_at,
               m.last_queried_at AS last_queried_at
        FROM memory_relations r
        JOIN memories m ON m.id = r.related_memory_id
        WHERE r.memory_id = ?
        ORDER BY r.related_memory_id ASC
      `).all(memoryId) as Memory[];
      return this.ok(rows);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_READ_FAILED, toErrorMessage(error), []);
    }
  }

  /** 批量刷新记忆的最近查询时间，返回受影响行数。 */
  public touchQueriedAt(ids: readonly number[]): DbResult<number>
  {
    const db = this.base_db;
    if (!db)
    {
      return this.fail(DB_RESULT_CODE_DB_UNAVAILABLE, DB_RESULT_MESSAGE_DB_UNAVAILABLE, 0);
    }
    const uniqueIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id))));
    if (uniqueIds.length === 0)
    {
      return this.ok(0);
    }
    try
    {
      const result = db
        .prepare(`UPDATE memories SET last_queried_at = ? WHERE id IN (${this.buildPlaceholders(uniqueIds.length)})`)
        .run(new Date().toISOString(), ...uniqueIds);
      return this.ok(result.changes);
    }
    catch (error)
    {
      return this.fail(DB_RESULT_CODE_WRITE_FAILED, toErrorMessage(error), 0);
    }
  }

  /** 判断字符串是否为合法记忆类型。 */
  private isMemoryTypeValue(value: unknown): value is Memory['type']
  {
    return value === MEMORY_TYPE_KNOWLEDGE || value === MEMORY_TYPE_EXPERIENCE;
  }

  /** 关联 id 归一：缺省视为空集合，非数组或含非整数元素返回 null。 */
  private normalizeRelatedIds(value: unknown): number[] | null
  {
    if (value === null || value === undefined)
    {
      return [];
    }
    if (!Array.isArray(value))
    {
      return null;
    }
    const ids: number[] = [];
    for (const item of value)
    {
      if (typeof item !== 'number' || !Number.isInteger(item))
      {
        return null;
      }
      if (!ids.includes(item))
      {
        ids.push(item);
      }
    }
    return ids;
  }

  /** 生成指定数量的位置占位符。 */
  private buildPlaceholders(count: number): string
  {
    return new Array<string>(count).fill('?').join(', ');
  }
}
