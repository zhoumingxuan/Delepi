/**
 * 编排者记忆工具（记录 / 查询 / 删除 三件套）
 *
 * 边界：
 * - 仅注册进主智能体工具清单（prompt.ts buildMainTools），不注册进 EXECUTOR_TOOLS，执行子智能体不可见。
 * - 参数解析、错误归一与结果结构统一收口在 executeMemoryTool 内；执行分发链见 main-agent.ts。
 * - 记忆ID 由大模型显式录入：memories 元素必带 id，缺失或非法整批报错不写入。
 * - 查询结果的中文键名与中文类型值只在本层组装，仓储层与 SQL 查询保持数据库英文字段。
 */

import {
  MEMORY_ERR,
  deleteMemories,
  describeMemoryValueType,
  queryMemoriesByIds,
  queryMemoriesByTimeRange,
  recordMemories,
  type MemoryOrigin,
  type MemoryQueryOutcome,
  type MemoryRecordView,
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
- 只有可被复用的【沉淀经验】和可被复用的【知识】才能被录入为【记忆】
`;
}

function buildMainMemoryQueryDescription(): string {
  return `
【记忆】查询器，按【记忆ID】或【创建时间范围】查询记忆；时间范围跨度不超过一天。
- 同时也是【回忆】的有效手段。
- **注意：尽量【少做或不做】重复的【记忆ID】查询**。
`;
}

function buildMainMemoryDeleteDescription(): string {
  return `
【记忆】删除器
**适用条件：记忆已经失效，记忆录入错误、记忆无法被复用**
`;
}

// ============================================================
// 参数 Schema
// ============================================================

/** 记忆记录工具参数 Schema：memories 数组批量入参，元素必含 id（大模型显式录入） */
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
            id: {
              type: 'integer',
              minimum: 1,
              description:
                '记忆ID，正整数，不得与记忆库中已有记忆ID或同批次其它元素重复',
            },
            type: {
              type: 'string',
              description: '记忆类型，如（沉淀经验/知识/约束规则）等等，不得超过6个字',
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
                `需要记忆的内容，要求:
                  - a. 必须准确符合记忆类型。
                  - b. 表述默认简单，但不得【过度简单】，不得丢失【关键信息】，并且必须自包含，禁止任何指代性表述。
                  - c. 必须具备【高通用性、高可复用性】。
                  - d. 禁止出现任何【冗长】且【无任何复用性】的文字描述`,
            },
            applicable_scenes: {
              type: 'string',
              minLength: 1,
              maxLength: 500,
              description: '适用条件和场景，至少写明适用环境，未注明默认为本机，至少写明哪些场景下该记忆【不可用】；至少写明哪些场景下该记忆【明确可用】',
            },
            related_ids: {
              type: 'array',
              items: { type: 'integer', minimum: 1 },
              description:
                '关联记忆ID数组，依据【记忆关联规则】填入',
            },
          },
          required: ['id', 'type', 'title', 'content', 'applicable_scenes'],
          additionalProperties: false,
        },
      },
    },
    required: ['memories'],
    additionalProperties: false,
  } satisfies ToolSchema;
}

/** 记忆查询工具参数 Schema：ids 与 start_time/end_time 二选一；时间范围两端必填且跨度不超过 24 小时 */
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
          '时间范围起点（含），格式 "YYYY-MM-DD HH:mm:ss"；按时间范围查询时必填',
      },
      end_time: {
        type: 'string',
        description:
          '时间范围终点（含），格式 "YYYY-MM-DD HH:mm:ss"；按时间范围查询时必填，与起点跨度不超过 24 小时',
      },
    },
    additionalProperties: false,
    oneOf: [
      { required: ['ids'] },
      { required: ['start_time', 'end_time'] },
    ],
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

function failTool(code: string, message: string, field: string, index: number = -1): ToolResult {
  return buildToolResult({ success: false, code, message, data: { index, field } });
}

const MEMORY_TIME_HOUR_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2})$/;
const MEMORY_TIME_SECOND_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const MEMORY_HOUR_BOUNDARY_LAST_UNIT = 59;

const MEMORY_TIME_RANGE_MAX_SPAN_MS = 24 * 60 * 60 * 1000;

type MemoryTimeParseResult =
  | { ok: true; value: string; epochMs: number }
  | { ok: false; reason: string };

/**
 * 解析时间边界：只接受 "YYYY-MM-DD HH" 与 "YYYY-MM-DD HH:mm:ss"；
 * 整小时按边界侧展开（起点 :00:00 / 终点 :59:59），并用 Date 回环校验非法日历值（如 02-30）。
 * 缺省或空串返回 ''，由调用方判定该端是否缺失。
 */
function parseMemoryTimeBound(raw: unknown, isEnd: boolean): MemoryTimeParseResult {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '', epochMs: 0 };
  }
  if (typeof raw !== 'string') {
    return { ok: false, reason: `时间参数必须是字符串，实际为 ${describeMemoryValueType(raw)}` };
  }
  const text = raw.trim();
  if (text === '') {
    return { ok: true, value: '', epochMs: 0 };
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
    epochMs: probe.getTime(),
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

function executeRecordMemories(args: Record<string, unknown>, origin: MemoryOrigin): ToolResult {
  const memories = args['memories'];
  if (Array.isArray(memories)) {
    for (let index = 0; index < memories.length; index += 1) {
      const element = memories[index];
      if (
        element &&
        typeof element === 'object' &&
        !Array.isArray(element) &&
        (element as Record<string, unknown>)['id'] === undefined
      ) {
        return failTool(
          MEMORY_ERR.MEMORY_RECORD_INVALID,
          `第${index + 1}个元素的记忆ID缺失`,
          'id',
          index,
        );
      }
    }
  }
  const outcome = recordMemories(memories as readonly unknown[], origin);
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
        type_label: record.type,
        title: record.title,
        applicable_scenes: record.applicable_scenes,
        related_memories: record.related_memories,
        created_at: record.created_at,
      })),
    },
  });
}

/**
 * 单条记忆的展示视图：中文键名与中文类型值仅在本层组装。
 * query_memories 工具输出与主智能体系统提示的记忆注入块共用本函数，保证两侧单条记忆字段逐字一致；
 * 关联记忆项与外层单条记忆使用同一套中文键名（记忆ID / 记忆标题 / 适用条件），与仓储层英文字段一一对应。
 */
export function toMemoryDisplayItem(record: MemoryRecordView, conversationId?: string) {
  return {
    记忆ID: record.id,
    由当前会话产生: conversationId && record.conversation_id === conversationId ? '是' : '否',
    ...(record.project_id ? { 关联项目ID: record.project_id } : {}),
    记忆类型: record.type,
    记忆标题: record.title,
    记忆内容: record.content,
    适用条件: record.applicable_scenes,
    关联记忆项: record.related_memories.map((item) => ({
      记忆ID: item.id,
      记忆标题: item.title,
      适用条件: item.applicable_scenes,
    })),
    记忆创建时间: record.created_at,
  };
}

function executeQueryMemories(args: Record<string, unknown>, conversationId?: string): ToolResult {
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
    if (start.value === '' || end.value === '') {
      return failTool(
        MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
        '时间范围查询必须同时给出 start_time 与 end_time',
        start.value === '' ? 'start_time' : 'end_time',
      );
    }
    if (start.value > end.value) {
      return failTool(
        MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
        `时间范围非法：起点 ${start.value} 晚于终点 ${end.value}`,
        'start_time',
      );
    }
    if (end.epochMs - start.epochMs > MEMORY_TIME_RANGE_MAX_SPAN_MS) {
      const spanHours = ((end.epochMs - start.epochMs) / 3600000).toFixed(2);
      return failTool(
        MEMORY_ERR.MEMORY_ARGUMENT_INVALID,
        `时间范围跨度非法：start_time 与 end_time 间隔不得超过 24 小时，实际为 ${spanHours} 小时`,
        'end_time',
      );
    }
    outcome = queryMemoriesByTimeRange(start.value, end.value);
  }

  // 中文键名与中文类型值仅在本层组装：单条记忆与返回体 data 三键（记忆数量 / 未找到的记忆ID / 记忆列表）均为中文，仓储层与 SQL 查询保持数据库英文字段
  const memoryItems = outcome.records.map(record => toMemoryDisplayItem(record, conversationId));

  if (!outcome.ok) {
    return buildToolResult({
      success: false,
      code: outcome.code,
      message: outcome.message,
      data: { index: -1, field: '' },
    });
  }
  const missingText =
    outcome.missing_ids.length > 0 ? `，${outcome.missing_ids.length} 个记忆ID未找到（库中不存在）` : '';
  return buildToolResult({
    success: true,
    message: `成功查询 ${outcome.records.length} 条记忆${missingText}`,
    data: {
      记忆数量: memoryItems.length,
      未找到的记忆ID: outcome.missing_ids,
      记忆列表: memoryItems,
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
export function executeMemoryTool(name: string, rawArguments: string, origin: MemoryOrigin = {}): ToolResult {
  try {
    const args = parseMemoryToolArguments(rawArguments);
    if (name === MAIN_MEMORY_RECORD_TOOL_NAME) {
      return executeRecordMemories(args, origin);
    }
    if (name === MAIN_MEMORY_QUERY_TOOL_NAME) {
      return executeQueryMemories(args, origin.conversationId);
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
