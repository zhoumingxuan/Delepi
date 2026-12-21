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
- 仅录入来源明确、可在后续任务中【多次复用】且有助于减少【误判】的关键信息。
- 录入前核对已有记忆，避免重复。禁止录入流水账或仅短期有效的信息。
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
              description: '记忆类型，按后续复用目的自行归类，如用户偏好、约束规则、业务知识、沉淀经验等，不得超过6个字。',
            },
            title: {
              type: 'string',
              minLength: 1,
              description: '记忆标题必须【准确、简洁】，并包含【记忆内容】的【关键特性】。',
            },
            content: {
              type: 'string',
              minLength: 1,
              description:
                `记忆内容必须准确符合【记忆类型】，具备【高通用性、高可复用性】。
                  - 内容必须自包含，写清具体对象、关键结论及其依据，禁止任何指代性表述。
                  - 表述应简洁，但不得过度简化或丢失【关键信息】。禁止冗长且无复用价值的描述。`,
            },
            applicable_scenes: {
              type: 'string',
              minLength: 1,
              maxLength: 500,
              description: '适用环境默认为本机。涉及特定环境时，必须写明脱离当前对话仍可识别的环境标识或运行条件，禁止使用【目标环境】等指代性表述。分别说明本条记忆【明确可用】和【不可用】的场景。',
            },
            related_ids: {
              type: 'array',
              items: { type: 'integer', minimum: 1 },
              description: '【记忆关联规则】仅填入有助于理解或正确应用本条记忆的已有记忆ID，无关联时省略。',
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
