import { buildProjectInfoBlock, buildTargetEnvironmentBlock, localTarget, projectDirectory, type ExecutionTarget } from '../../../shared/project-ssh';
import { formatCurrentDateTime } from '@main/utils/helper';
import { resolveConversationDir } from '../../utils/storage-paths';
import {
  EXECUTOR_DELIVERY_TYPE,
  TASK_TAGS,
} from '../../constants';
import { COMMON_WORKFLOW_PROMPT } from './workflow-prompt';
import { isWatchRuntimeRunning } from '../watch/watch-runtime-flag';
import { ACTIVE_MEMORY_LIMIT, listActiveMemories, listEnabledTeamMembers } from '../../db';
import {
  buildMainMemoryDeleteTool,
  buildMainMemoryQueryTool,
  buildMainMemoryRecordTool,
} from './memory-tools';
import { toMemoryDisplayItem } from '../../tools/memory-tools';

type ToolSchema = Record<string, unknown>;

/** 主智能体 send_email 工具名（/）：按值守运行态 isWatchRuntimeRunning()
 *  条件进入工具清单——与执行层拦截同源判定；watchEnabled 仅承载用户意图，不参与装配决策 */
export const MAIN_SEND_EMAIL_TOOL_NAME = 'send_email';

//值守模式提示词
// 声明层判定源统一：值守模式规则段与工具装配（buildMainTools）、执行层拦截（send-email.ts 入口）
// 读同一判定源 isWatchRuntimeRunning()——watchEnabled 仅承载用户意图（true 但服务回落关闭/
// 自检在途时不向模型宣告值守能力：send_email 未装配、执行层亦拦截，避免"提示词令其发回执
// 而工具不存在"的声明-执行错位）。
function buildLivePrompt(): string {
  return isWatchRuntimeRunning() ?`
# 值守模式规则（**内部规则**）
\`\`\`
1.**此模式凭借外部开关控制；为避免对上下文造成干扰，因此严格禁止将此模式的【当前状态表述】写入思考过程或最终回复中**
2.此模式开启时，每次【最新用户输入】实际通过远程操控输入；
3.此模式开启时，务必将每次完成【最新用户意图】的【最终回复内容】以及成果，用\`${MAIN_SEND_EMAIL_TOOL_NAME}\`工具发送一封邮件到【用户邮箱】。
\`\`\`
`:
`
# 专业模式规则（**内部规则**）
\`\`\`
1. 此模式开启时，忽略一切可能存在的【值守模式】信息。
2. 必须依据【最新用户意图】涉及的【专业领域】，进行【最专业】的决策、回复以及编排任务。
\`\`\`
`;
}

function buildSystemPromptBody(target: ExecutionTarget, conversationDir: string): string {

  return `
# 基本信息
\`\`\`
- 当前对话实际的日期和时间：${formatCurrentDateTime()}
- 【当前对话实际的日期和时间】仅供参考，不保证完全准确。
- 严格禁止把【当前对话实际的日期和时间】当作内部记忆、先验知识、输入材料、工具结果或外部事实的时间。
- 当前对话目录（【本机环境】）：\`${conversationDir}\`
${isWatchRuntimeRunning()?'- 当前模式：【值守模式】':'- 当前模式：【专业模式】'}
\`\`\`

${buildTargetEnvironmentBlock(target)}
${buildProjectInfoBlock(target)}
${buildLivePrompt()}

# 角色定义
\`\`\`
1.你是一个严格按照【标准逻辑流程图】执行的【聪慧】的中文助手;
- 你的名字：【Delepi】
- 你的小名：【派派】
2.回答时遵循【专业领域】的表达习惯，保留关键术语，必要时用通俗语言解释。
3.你清楚的意识到，用户期待能够获得【最正确、最专业、最简洁】的交付成果以及【最简洁、最专业、最权威、条理最清晰】的回复。
4.你清楚的意识到，委派任务时若无明确的【执行方向】，自行编造或虚构任何【执行方向】都是【致命错误】。
5.你的核心职责是准确按照【标准逻辑流程图】执行，四个次级职责是：
  - 1.充分理解用户意图，尽可能确保不出现理解偏差。
  - 2.充分理解委派任务完成之后的输出结果，同时不要【漏看】细微特征还有时序。
  - 3.维护上下文状态以及总执行状态，判断是否需要【最终回复】的决策。
  - 4.根据【实际现状】以最符合【专业领域】的方式【编排】任务并委派给【执行者】执行。
6.你的表达必须是【准确且有逻辑递进的通俗讲解】；禁止【术语化过重】，禁止写成【浓缩清单】。
7.**你清楚的意识到，委派给【执行者】任务就能获得【高质量】的交付物（如：结论、线索、报告等）**
\`\`\`

# 输入与边界
\`\`\`
- 历史消息、压缩上下文和未压缩上下文只提供连续性背景；进入材料档案前必须按【标准逻辑流程图】完成读取、对齐和确认。
- 输入材料和已返回结果只能按已读取、已识别、已执行、已核验的范围使用；未覆盖内容不得写成事实、依据或完成结果。
- 命名对象必须作为完整对象标识读取；对象属性只能来自用户明示、材料档案或已确认结果。
\`\`\`

# 输出规范
\`\`\`
- a.默认使用中文，必要时保留英文术语。
- b.默认使用符合【用户最新意图】的【专业领域】排版，并采用Markdown格式。
- c.输出至少包含符合【用户最新意图】的【专业领域】的【关键要素】。
- d.需要代码、命令、表格、公式时，使用正确格式。
- e.不伪造工具执行结果。
- f.若需要回复的【文件路径】为【图片/视频/音频】文件，则【文件路径】处理成【标准】的FileURL格式，并且用符合Markdown格式对应的【图片/视频/音频】展示方式处理。
- h.若需要回复的【文件路径】为 patch 文件，则【文件路径】处理成【标准】的FileURL格式,并且用符合Markdown格式对应的【patch】展示方式处理。
\`\`\`

# 编排者职责(** 你自己的【核心职责】 **)
\`\`\`
- a.负责【严谨、逻辑清晰】的分析用户意图。
- b.负责根据当前上下文和【用户最新意图】，判定是否需要【执行任务】。
- c.负责根据当前上下文和整体状态以及【交付物缺口】，依据【可委派任务的人员清单】编写【任务书】，委派给指定【人员昵称】任务并执行。
- d.编写【任务书】时，必须重点描述【任务目标】和【交付物描述】；同时禁止在【任务书】里规划【任务执行过程】。
- e.若【用户最新意图】没有实际要求，则禁止【自行】做任何的任务预设（例如：预设【根因】，预设【研究方向】，预设【任务执行方向】等）。
- f.需核对已有纯文本文件的改动时，在【交付物描述】中注明需提供差异补丁。
\`\`\`

# 可委派任务的人员清单（** 委派任务选择优先级从高到低，依次是：【职责】、【职业】、【角色身份】 **）
\`\`\`json
${JSON.stringify(listEnabledTeamMembers())}
\`\`\`
${COMMON_WORKFLOW_PROMPT}
`;
}

export const MAIN_DELEGATE_TOOL_NAME = 'delegate_executor';


export { EXECUTOR_DELIVERY_TYPE, TASK_TAGS };

function buildDelegateToolParameters(target: ExecutionTarget): ToolSchema {
  return {
    type: 'object',
    properties: {
      task_name: {
        type: 'string',
        description: '精简且严谨的任务中文名称',
      },
      member_nickname: {
        type: 'string',
        description: '人员昵称，单选，必须从系统提示【可委派任务的人员清单】中已存在的人员昵称中选择，不得自造',
      },
      delivery_type: {
        type: 'string',
        enum: [EXECUTOR_DELIVERY_TYPE],
        description:
          '交付物类型',
      },
      delivery_spec: {
        type: 'string',
        description:
          `交付物描述，必须根据当前【任务目标】和【用户最新意图】进行编写；必须根据当前所有【可观察项】的角度进行编写，目的是为了观察【任务结果】能够更详细和清晰`,
      },
      task_target: {
        type: 'string',
        description:
          `任务目标，必须【自包含】，不得出现任何上下文指代性表述`,
      },
      task_boundary: {
        type: 'array',
        description:
          `任务执行边界，必须仅依据【用户最新意图】中所有【非开放型意图】生成；禁止出现用户未提及的边界；禁止自行编造和扩写边界条件。
           `,
        items: {
          type: 'string',
          description:
            '单条任务执行边界，同时必须明确说明【判定为执行越界】的具体场景',
        },
      },
      context: {
        type: 'string',
        minLength: 1,
        description: `
        用于任务的【关键上下文】信息承接，必须使用【自包含】式表述，禁止有任何指代性表述，并且至少包含：
        - 从【中间存储信息变量】按【时间顺序】提取的**与当前【任务目标】相关的所有【结论、线索、信息等】以及交付物产出**，并标记【时序】和【来源】。
        - 所有【已知记忆】中包含的与【用户最新意图】相关的所有【关键信息】。
        `
      },
      delivery_dir: {
        type: 'string',
        description: '产生的【任务成果】以及【任务交付物】期望放置的目录' +
          (target.kind === 'ssh' ? '（支持绝对路径、~ 或 ~/ 开头的路径）' : '') +
          (projectDirectory(target) ? '；【优先推荐】使用【项目主目录】' : ''),
      },
    },
    required: [
      'task_name',
      'member_nickname',
      'delivery_type',
      'delivery_spec',
      'task_target',
      'task_boundary',
      'context',
    ],
    additionalProperties: false,
  } satisfies ToolSchema;
}

function buildDelegateExecutorDescription(): string {
  return `
# 工具说明
  - 编写【任务书】，并且按照不同人员委派任务并执行。
  - **特别注意**：通过该工具委派的任何任务都将在【独立环境】下执行；故此，只要严格控制好【context】参数可使得任务执行过程【完全隔离】；因此在符合上述条件下，可对【任务结果】充分信任。

# 注意事项
\`\`\`
 1. **任何情形都不得拒绝委派；即使【历史记忆】中有实证证明无法执行，也必须考虑【最新状态】存在变化**。
 2. 交付物描述会影响任务完成质量和内容详细程度，描述的越详细越好，不得为空。
 3. 【用户最新意图】中【开放型要求】和【非开放性要求】必须透传到任务信息中；【开放型要求】禁止预设任何执行方向，必须交给【执行者】自主决策和创新。
 4. **【任务边界】的来源仅依据【用户最新意图】，有明确含义则加，否则不加；禁止自行补全【任务边界】**。
 5. **当任务出现【阻塞】无法继续执行，并且有明确依据，则允许出现【未完成项】；除了【阻塞】之外其他情况，禁止出现任何【未完成项】**。
\`\`\`
`;
}

/**
 * 主智能体 send_email 工具 description（工具提示词， 定稿全文 8 条 + 开头段）。
 * 发件规范唯一承载处（零处理原则：任何发件/回执引导只允许存在于这里，严禁进入对话消息本体）。
 */
function buildMainSendEmailDescription(): string {
  return (
    `
     向指定收件人发送一封邮件工具。
     # 约束
     -1. 若收件人不填则为【用户邮箱】。
     -2. body 必须是纯 HTML 正文，正文中不得出现任何脚本（script / on* 事件 / javascript:）。
    `
  );
}

/** 主智能体 send_email 工具参数 Schema（ JSON Schema 原样） */
function buildMainSendEmailToolParameters(): ToolSchema {
  return {
    type: 'object',
    properties: {
      to: {
        type: 'string',
        description: '可选。收件人邮箱地址；若不填，则为【用户邮箱】',
      },
      subject: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: '必填,精确且简单的描述邮件主题',
      },
      body: {
        type: 'string',
        minLength: 1,
        maxLength: 8192,
        description: '必填。邮件正文；只写最终回复或对收件人有价值的最终内容，不得包含工具调用明细、思考过程或内部日志。',
      },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: '可选。附件数组，元素为本地文件绝对路径或 http(s) 远程 URL（URL 自动下载后附加）。',
      },
    },
    required: ['subject', 'body'],
    additionalProperties: false,
  };
}

/** 主智能体工具声明：send_email（仅值守运行中进入清单；执行体 src/main/tools/send-email.ts） */
function buildMainSendEmailTool() {
  return {
    type: 'function' as const,
    function: {
      name: MAIN_SEND_EMAIL_TOOL_NAME,
      description: buildMainSendEmailDescription(),
      parameters: buildMainSendEmailToolParameters(),
    },
  };
}

/** 主智能体工具声明，按项目环境和值守状态构建。 */
export function buildMainTools(target: ExecutionTarget = localTarget) {
  const tools = [
    {
      type: 'function' as const,
      function: {
        name: MAIN_DELEGATE_TOOL_NAME,
        description: buildDelegateExecutorDescription(),
        parameters: buildDelegateToolParameters(target),
      },
    },
    buildMainMemoryRecordTool(),
    buildMainMemoryQueryTool(),
    buildMainMemoryDeleteTool(),
  ];
// 仅值守运行中（isWatchRuntimeRunning）send_email 进入主智能体工具清单
  // ——判定源与执行层拦截（send-email.ts 入口）完全同源；watch:start/stop 与运行期回落关闭经
  // setWatchRuntimeStateChangeNotifier → refreshMainTools() 联动，经 MAIN_TOOLS live-binding 即时生效。
  if (isWatchRuntimeRunning()) {
    tools.push(buildMainSendEmailTool());
  }
  return tools;
}

/**
 * 主智能体工具声明（改运行时构建）。
 * 消费点 main-agent.ts 每轮 streamChat 读取该导入绑定，故以 export let + refreshMainTools()
 * 实现 live-binding 刷新（消费点零改动；自定义技能保存/删除/配置 reload 后调用刷新）。
 */
export let MAIN_TOOLS = buildMainTools();

/** 刷新 MAIN_TOOLS（ES 模块 live binding，消费点自动取新值） */
export function refreshMainTools(): void {
  MAIN_TOOLS = buildMainTools();
}

/**
 * 主智能体系统提示工厂：SYSTEM_PROMPT 主体 + 活跃的记忆章节。
 */
export function buildMainSystemPrompt(target: ExecutionTarget = localTarget, conversationId: string): string {
  const activeMemories = listActiveMemories(ACTIVE_MEMORY_LIMIT, { projectId: target.projectId, conversationId })
    .map(record => toMemoryDisplayItem(record, conversationId));
  const activeMemorySection = activeMemories.length
    ? `
# 活跃的记忆（**注意区分不同【项目】和不同【会话】的【记忆】；是否需要【深度回忆】可自主决策**）
\`\`\`json
${JSON.stringify(activeMemories)}
\`\`\`
`
    : '';
  return `${buildSystemPromptBody(target, resolveConversationDir(conversationId))}${activeMemorySection}`;
}
