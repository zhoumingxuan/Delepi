import {
  MAIN_MEMORY_RECORD_TOOL_NAME,
  MAIN_MEMORY_QUERY_TOOL_NAME,
  MAIN_MEMORY_DELETE_TOOL_NAME,
} from '../../tools/memory-tools';

type ToolSchema = Record<string, unknown>;

// ============================================================
// 工具描述
// ============================================================

function buildMainMemoryRecordDescription(): string {
  return `
【记忆】录入器
- ** 录入条件 **：
  - a.若存在某些有明确来源的【关键信息】预期会被【多次复用】且并有助于减少【误判】，则该【关键信息】可被录入为【记忆】。
  - b.【流水账】信息或仅具有【短暂有效】性信息不得被录入为记忆应当【删除】。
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
