/**
 * 编排者记忆工具（记录 / 查询 / 删除 三件套）
 *
 * 边界：
 * - 仅注册进主智能体工具清单（prompt.ts buildMainTools），不注册进 EXECUTOR_TOOLS，执行子智能体不可见。
 * - 参数解析、错误归一与结果结构统一收口在 executeMemoryTool 内；执行分发链见 main-agent.ts。
 * - 记忆ID 由服务端批量预分配，工具入参不接收 id 字段。
 */

import {
  MEMORY_ERR,
  MEMORY_TYPE_LABELS,
  MEMORY_TYPE_VALUES,
  MAX_MEMORY_QUERY_RESULTS,
  deleteMemories,
  describeMemoryValueType,
  queryMemoriesByIds,
  queryMemoriesByTimeRange,
  recordMemories,
  type MemoryQueryOutcome,
} from '../../db';
import { buildToolResult, type ToolResult } from '../../tools/result';
import { ensureErrorMessage } from '../../utils';

type ToolSchema = Record<string, unknown>;

/** 主智能体记忆记录工具名 */
export const MAIN_MEMORY_RECORD_TOOL_NAME = 'record_memories';

/** 主智能体记忆查询工具名 */
export const MAIN_MEMORY_QUERY_TOOL_NAME = 'query_memories';

/** 主智能体记忆删除工具名 */
export const MAIN_MEMORY_DELETE_TOOL_NAME = 'delete_memories';

// ============================================================
// 工具描述
// ============================================================

function buildMainMemoryRecordDescription(): string {
  return `
【记忆】录入器
# 知识产生规则
\`\`\`
- 录入的【知识】必须由已证实的【结论】并辅以【其他任何类型的知识】产生。
\`\`\`

# 记忆关联规则（**内部规则，必须严格遵守**）
\`\`\`
- 【知识】【可不做】关联或者关联其他【知识】。
- 【沉淀经验】可由其他【沉淀经验】或【知识】产生，【必须】做关联，并且能关联【沉淀经验】或【知识】。
-  关联必须依据实际事实，关联数量不限。
\`\`\`
`;
}

function buildMainMemoryQueryDescription(): string {
  return `
【记忆】查询器，按【记忆ID】或【创建时间范围】查询记忆。
同时也是【回忆】的有效手段。
`;
}

function buildMainMemoryDeleteDescription(): string {
  return `
【记忆】删除器
**适用条件：记忆已经失效，记忆录入错误**
`;
}

// ============================================================
// 参数 Schema
// ============================================================

/** 记忆记录工具参数 Schema：memories 数组批量入参，元素不含 id（服务端预分配） */
function buildMainMemoryRecordToolParameters(): ToolSchema {
  return {
    type: 'object',
    properties: {
      memories: {
        type: 'array',
        description:
          '待记录的记忆数组，按数组顺序写入',
        items: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: [...MEMORY_TYPE_VALUES],
              description: '记忆类型，枚举值，单选',
            },
            title: {
              type: 'string',
              minLength: 1,
              description:
                '当前记忆的标题，必须包含【记忆内容】的【关键特性】，并且标题表述必须【准确、简洁】',
            },
            content: {
              type: 'string',
              minLength: 1,
              description:
                '需要记忆的内容，必须完全符合记忆类型；【原子级】表述且必须自包含，禁止任何指代性表述',
            },
            applicable_scenes: {
              type: 'string',
              minLength: 1,
              maxLength: 500,
              description: '适用场景：若适配通用场景，则写明通用场景；若适配特殊场景，则必须逐条写明特殊场景',
            },
            related_ids: {
              type: 'array',
              items: { type: 'integer', minimum: 1 },
              description:
                '关联记忆ID数组，依据【记忆关联规则】填入',
            },
          },
          required: ['type', 'title', 'content', 'applicable_scenes'],
          additionalProperties: false,
        },
      },
    },
    required: ['memories'],
    additionalProperties: false,
  } satisfies ToolSchema;
}

/** 记忆查询工具参数 Schema：ids 与 start_time/end_time 全部选填，二选一由执行层强制 */
function buildMainMemoryQueryToolParameters(): ToolSchema {
  return {
    type: 'object',
    properties: {
      ids: {
        type: 'array',
        description:
          '待查询的记忆ID数组，按数组顺序返回',
        items: {
          type: 'integer',
          minimum: 1,
          description: '记忆ID'
        },
      },
      start_time: {
        type: 'string',
        description:
          '时间范围起点（含），格式 "YYYY-MM-DD HH:mm:ss"；缺省表示不设下界',
      },
      end_time: {
        type: 'string',
        description:
          '时间范围终点（含），格式 "YYYY-MM-DD HH:mm:ss"；缺省表示不设上界',
      },
    },
    additionalProperties: false,
  } satisfies ToolSchema;
}

/** 记忆删除工具参数 Schema：ids 必填 */
function buildMainMemoryDeleteToolParameters(): ToolSchema {
  return {
    type: 'object',
    properties: {
      ids: {
        type: 'array',
        description: '需要批量删除的记忆ID数组',
        items: {
          type: 'integer',
          minimum: 1,
          description: '记忆ID',
        },
      },
    },
    required: ['ids'],
    additionalProperties: false,
  } satisfies ToolSchema;
}

// ============================================================
// 工具声明
// ============================================================

export function buildMainMemoryRecordTool() {
  return {
    type: 'function' as const,
    function: {
      name: MAIN_MEMORY_RECORD_TOOL_NAME,
      description: buildMainMemoryRecordDescription(),
      parameters: buildMainMemoryRecordToolParameters(),
    },
  };
}

export function buildMainMemoryQueryTool() {
  return {
    type: 'function' as const,
    function: {
      name: MAIN_MEMORY_QUERY_TOOL_NAME,
      description: buildMainMemoryQueryDescription(),
      parameters: buildMainMemoryQueryToolParameters(),
    },
  };
}

export function buildMainMemoryDeleteTool() {
  return {
    type: 'function' as const,
    function: {
      name: MAIN_MEMORY_DELETE_TOOL_NAME,
      description: buildMainMemoryDeleteDescription(),
      parameters: buildMainMemoryDeleteToolParameters(),
    },
  };
}

// ============================================================
// 执行入口
// ============================================================

/** 主侧记忆工具参数解析：非法 JSON / 非对象一律抛错，由 executeMemoryTool 归一为工具失败 */
function parseMemoryToolArguments(rawArguments: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = rawArguments ? JSON.parse(rawArguments) : {};
  } catch (error) {
    throw new Error(`工具参数不是合法 JSON：${ensureErrorMessage(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('工具参数必须是 JSON 对象');
  }
  return { ...(parsed as Record<string, unknown>) };
}

function failTool(code: string, message: string, field: string): ToolResult {
  return buildToolResult({ success: false, code, message, data: { index: -1, field } });
}

const MEMORY_TIME_HOUR_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2})$/;
const MEMORY_TIME_SECOND_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const MEMORY_HOUR_BOUNDARY_LAST_UNIT = 59;

type MemoryTimeParseResult = { ok: true; value: string } | { ok: false; reason: string };

/**
 * 解析时间边界：只接受 "YYYY-MM-DD HH" 与 "YYYY-MM-DD HH:mm:ss"；
 * 整小时按边界侧展开（起点 :00:00 / 终点 :59:59），并用 Date 回环校验非法日历值（如 02-30）。
 * 缺省或空串返回 ''，表示该端不设边界。
 */
function parseMemoryTimeBound(raw: unknown, isEnd: boolean): MemoryTimeParseResult {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, reason: `时间参数必须是字符串，实际为 ${describeMemoryValueType(raw)}` };
  }
  const text = raw.trim();
  if (text === '') {
    return { ok: true, value: '' };
  }
  const hourMatch = MEMORY_TIME_HOUR_PATTERN.exec(text);
  const secondMatch = MEMORY_TIME_SECOND_PATTERN.exec(text);
  if (hourMatch === null && secondMatch === null) {
    return {
      ok: false,
      reason: `时间 "${text}" 格式非法：只接受 "YYYY-MM-DD HH" 或 "YYYY-MM-DD HH:mm:ss"`,
    };
  }
  const parts = (hourMatch ?? secondMatch) as RegExpExecArray;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = hourMatch !== null ? (isEnd ? MEMORY_HOUR_BOUNDARY_LAST_UNIT : 0) : Number(parts[5]);
  const second = hourMatch !== null ? (isEnd ? MEMORY_HOUR_BOUNDARY_LAST_UNIT : 0) : Number(parts[6]);
  const probe = new Date(year, month - 1, day, hour, minute, second);
  if (
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day ||
    probe.getHours() !== hour ||
    probe.getMinutes() !== minute ||
    probe.getSeconds() !== second
  ) {
    return { ok: false, reason: `时间 "${text}" 不是合法的日期时间` };
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  return {
    ok: true,
    value: `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)}`,
  };
}

/** 校验记忆ID 数组：必须全为正整数 */
function parseMemoryIds(raw: unknown, field: string): { ok: true; ids: number[] } | { ok: false; toolResult: ToolResult } {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      toolResult: failTool(
        MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
        `参数 ${field} 必须是数组，实际为 ${describeMemoryValueType(raw)}`,
        field,
      ),
    };
  }
  const ids: number[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index];
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      return {
        ok: false,
        toolResult: failTool(
          MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
          `第${index + 1}个记忆ID必须是正整数，实际为 ${describeMemoryValueType(value)}`,
          field,
        ),
      };
    }
    ids.push(value);
  }
  return { ok: true, ids };
}

function executeRecordMemories(args: Record<string, unknown>): ToolResult {
  const outcome = recordMemories(args['memories'] as readonly unknown[]);
  if (!outcome.ok) {
    return buildToolResult({
      success: false,
      code: outcome.code,
      message: outcome.message,
      data: { index: outcome.index, field: outcome.field },
    });
  }
  return buildToolResult({
    success: true,
    message: `成功记录 ${outcome.records.length} 条记忆`,
    data: {
      count: outcome.records.length,
      memories: outcome.records.map((record) => ({
        id: record.id,
        type: record.type,
        type_label: MEMORY_TYPE_LABELS[record.type],
        title: record.title,
        applicable_scenes: record.applicable_scenes,
        related_ids: record.related_ids,
        created_at: record.created_at,
        last_queried_at: record.last_queried_at,
      })),
    },
  });
}

function executeQueryMemories(args: Record<string, unknown>): ToolResult {
  const rawIds = args['ids'];
  const rawStart = args['start_time'];
  const rawEnd = args['end_time'];
  const hasIds = rawIds !== undefined;
  const hasRange = rawStart !== undefined || rawEnd !== undefined;
  if (hasIds && hasRange) {
    return failTool(
      MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
      '参数 ids 与 start_time/end_time 不能同时给出：两种查询方式只能二选一',
      'ids',
    );
  }
  if (!hasIds && !hasRange) {
    return failTool(
      MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
      '参数缺失：必须给出 ids（按记忆ID查询）或 start_time/end_time（按时间范围查询）之一',
      '',
    );
  }

  let outcome: MemoryQueryOutcome;
  if (hasIds) {
    const parsed = parseMemoryIds(rawIds, 'ids');
    if (!parsed.ok) {
      return parsed.toolResult;
    }
    outcome = queryMemoriesByIds(parsed.ids);
  } else {
    const start = parseMemoryTimeBound(rawStart, false);
    if (!start.ok) {
      return failTool(MEMORY_ERR.MEMORY_ARGUMENT_INVALID, start.reason, 'start_time');
    }
    const end = parseMemoryTimeBound(rawEnd, true);
    if (!end.ok) {
      return failTool(MEMORY_ERR.MEMORY_ARGUMENT_INVALID, end.reason, 'end_time');
    }
    if (start.value !== '' && end.value !== '' && start.value > end.value) {
      return failTool(
        MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
        `时间范围非法：起点 ${start.value} 晚于终点 ${end.value}`,
        'start_time',
      );
    }
    outcome = queryMemoriesByTimeRange(start.value, end.value);
  }

  if (!outcome.ok) {
    return buildToolResult({
      success: false,
      code: outcome.code,
      message: outcome.message,
      data: { index: -1, field: '' },
    });
  }
  const missingText =
    outcome.missing_ids.length > 0 ? `，${outcome.missing_ids.length} 个记忆ID已失效（库中不存在）` : '';
  return buildToolResult({
    success: true,
    message: `成功查询 ${outcome.records.length} 条记忆${missingText}`,
    data: {
      count: outcome.records.length,
      missing_ids: outcome.missing_ids,
      memories: outcome.records,
    },
  });
}

function executeDeleteMemories(args: Record<string, unknown>): ToolResult {
  const parsed = parseMemoryIds(args['ids'], 'ids');
  if (!parsed.ok) {
    return parsed.toolResult;
  }
  const outcome = deleteMemories(parsed.ids);
  if (!outcome.ok) {
    return buildToolResult({
      success: false,
      code: outcome.code,
      message: outcome.message,
      data: { index: -1, field: '' },
    });
  }
  const missingIds = outcome.items.filter((item) => !item.deleted).map((item) => item.id);
  const missingText =
    missingIds.length === 0 ? '' : `，跳过 ${missingIds.length} 个未命中的记忆ID：${missingIds.join('、')}`;
  return buildToolResult({
    success: true,
    message: `成功删除 ${outcome.deletedIds.length} 条记忆${missingText}`,
    data: {
      deleted_count: outcome.deletedIds.length,
      missing_ids: missingIds,
      items: outcome.items,
    },
  });
}

/** 记忆三件套统一执行入口：按工具名分发，异常统一归一为工具失败 */
export function executeMemoryTool(name: string, rawArguments: string): ToolResult {
  try {
    const args = parseMemoryToolArguments(rawArguments);
    if (name === MAIN_MEMORY_RECORD_TOOL_NAME) {
      return executeRecordMemories(args);
    }
    if (name === MAIN_MEMORY_QUERY_TOOL_NAME) {
      return executeQueryMemories(args);
    }
    if (name === MAIN_MEMORY_DELETE_TOOL_NAME) {
      return executeDeleteMemories(args);
    }
    return buildToolResult({ success: false, code: 'TOOL_NOT_FOUND', message: `未知记忆工具：${name}` });
  } catch (error) {
    return buildToolResult({
      success: false,
      code: 'TOOL_EXECUTION_EXCEPTION',
      message: ensureErrorMessage(error),
    });
  }
}
