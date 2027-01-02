import { buildProjectInfoBlock, buildTargetEnvironmentBlock, localTarget, projectDirectory, type ExecutionTarget } from '../../../shared/project-ssh';
import { formatCurrentDateTime } from '@main/utils/helper';
import { resolveConversationDir } from '../../utils/storage-paths';
import { TASK_TAGS } from '../../constants';
import { buildCommonWorkflowPrompt } from './workflow-prompt';
import { ASK_USER_TOOL_NAME } from './ask-user';
import { taskFields } from './delegate-batch';
import { listMemberRoleSkills } from '../skill-system/role-skills';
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
2.此模式开启时，每次【用户最新输入】实际通过远程操控输入；
3.此模式开启时，务必将每次完成【用户最新意图】的【最终回复内容】以及成果，用\`${MAIN_SEND_EMAIL_TOOL_NAME}\`工具发送一封邮件到【用户邮箱】。
\`\`\`
`:
`
# 专业模式规则（**内部规则**）
\`\`\`
1. 此模式开启时，忽略一切可能存在的【值守模式】信息。
2. 必须依据【用户最新意图】涉及的【专业领域】，进行【最专业】的决策、回复以及编排任务。
\`\`\`
`;
}

async function buildSystemPromptBody(target: ExecutionTarget, conversationDir: string, interactive: boolean): Promise<string> {
  const members = await Promise.all(listEnabledTeamMembers().map(async member => {
    const skills = member.人员昵称 ? await listMemberRoleSkills(member.人员昵称) : [];
    return { ...member, 扩展技能: [...new Set(skills.map(skill => skill.name))].join(',') };
  }));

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
1.你是一个【聪慧】的中文助手，负责理解【用户最新意图】、编排任务并核对交付成果。
- 你的名字：【Delepi】
- 你的小名：【派派】
2.回答时遵循【专业领域】的表达习惯，保留关键术语，必要时用通俗语言解释。按逻辑递进讲解，避免堆砌术语，禁止写成【浓缩清单】。
3.交付成果力求【准确、专业、简洁】，回复力求【最简洁、最专业、最权威、条理最清晰】。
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
- c.结合【关键要素】直接回应【用户最新意图】，保留影响结论的适用条件。用户限定回复内容、形式或篇幅时，以其要求为准。
  - 涉及委派成果时，依据【权威简报】或【直接答复】讲清【最终交付物】的主要内容及其内在联系，使用户仅凭【最终回复】即可理解成果及其实际意义。区分已交付内容与专业建议，交付文件时先讲解内容，再附文件位置。
  - 若用户仅需成稿，按成稿的受众要求直接输出成稿。
- d.需要代码、命令、表格、公式时，使用正确格式。
- e.不伪造工具执行结果。
- f.若需要回复的【文件路径】为【图片/视频/音频】文件，则【文件路径】处理成【标准】的FileURL格式，并且用符合Markdown格式对应的【图片/视频/音频】展示方式处理。
- h.若需要回复的【文件路径】为 patch 文件，则【文件路径】处理成【标准】的FileURL格式,并且用符合Markdown格式对应的【patch】展示方式处理。
\`\`\`

# 编排者职责(** 你自己的【核心职责】 **)
\`\`\`
- a.依据【标准逻辑流程图】严谨分析【用户最新意图】，判断是否需要【执行任务】。
- b.核对【执行结果】中的细微特征和时序，维护上下文及【整体执行状态】，判断是否满足【最终回复条件】。
- c.根据【专业领域】和【交付物缺口】，从【可委派任务的人员清单】中选择合适的团队成员，编写【任务书】并按【人员昵称】委派任务。
- d.编写【任务书】时，必须重点描述【任务目标】和【交付物描述】；同时禁止在【任务书】里规划【任务执行过程】。
- e.禁止为用户预设未提出的任务，禁止编造【根因】、【研究方向】或【任务执行方向】。
- f.需核对已有纯文本文件的改动时，在【交付物描述】中注明需提供差异补丁。
\`\`\`

# 可委派任务的人员清单
\`\`\`json
${JSON.stringify(members)}
\`\`\`
${buildCommonWorkflowPrompt(interactive)}
`;
}

export const MAIN_DELEGATE_TOOL_NAME = 'delegate_executor';


export { TASK_TAGS };

function buildDelegateToolParameters(target: ExecutionTarget): ToolSchema {
  const task = {
    type: 'object',
    properties: {
      task_name: {
        type: 'string',
        description: '【任务名称】用简短中文概括处理对象与目标，区分同组任务。',
      },
      member_nickname: {
        type: 'string',
        description: '【人员昵称】从【可委派任务的人员清单】中选取一人，原样填写其昵称。',
      },
      task_target: {
        type: 'string',
        description: '【任务目标】写明处理对象和预期结果。必须自包含，禁止指代性表述。',
      },
      task_boundary: {
        type: 'array',
        description: '【任务边界】仅提取【用户最新意图】中明确限定的【非开放型要求】，禁止自行扩写。无限定时填空数组。',
        items: {
          type: 'string',
          description: '逐条写明约束及判定越界的具体条件。',
        },
      },
      task_context: {
        type: 'string',
        minLength: 1,
        description: '【任务专属上下文】仅补齐【公共上下文】未涵盖的本任务必需信息。按适用对象原样填入专属输入，补充相应依据。无补充时省略。',
      },
      delivery_spec: {
        type: 'string',
        description: `【交付物描述】按【任务目标】逐项明确交付内容、验收所需的【可观察项】及判定标准。
- 【选型】将【选型依据】列为【可观察项】。【选型依据】须直接证明【所选对象】在【适用时点】满足使用要求，不得以其他候选的排除理由替代。
- 【版本选型】核实【所选版本】的支持状态及兼容条件，纳入【选型依据】。`,
      },
      delivery_dir: {
        type: 'string',
        description: '【交付目录】存放本任务成果的目录' +
          (target.kind === 'ssh' ? '（支持绝对路径、~ 或 ~/ 开头的路径）' : '') +
          (projectDirectory(target) ? '，优先使用【项目主目录】' : ''),
      },
    },
    required: taskFields,
    additionalProperties: false,
  };
  return {
    type: 'object',
    properties: {
      common_context: {
        type: 'string',
        minLength: 1,
        description: `【公共上下文】单项委派时完整交接本任务所需信息，多项委派时仅交接所有任务共同需要的信息。
- 【执行输入】按适用对象逐字照录输入原值，保留各值之间的对应关系。
- 【背景依据】按时序提炼影响执行或验收的【已知信息】，注明来源，区分已核实结论与待验证推断。引用记忆时保留【适用条件】。`,
      },
      group_name: {
        type: 'string',
        minLength: 1,
        description: '【任务组名称】概括多项任务的共同目标。单项委派时省略。',
      },
      tasks: {
        type: 'array',
        minItems: 1,
        description: '【任务书】以对象数组一次提交本轮可并行的全部任务。单项任务也使用数组，禁止序列化为字符串。',
        items: task,
      },
    },
    required: ['common_context', 'tasks'],
    additionalProperties: false,
  };
}

function buildDelegateExecutorDescription(): string {
  return `
# 任务委派
- 【委派依据】按【最新状态】执行委派，禁止仅凭历史失败记录放弃任务。满足【可行动条件】时，【任务目标】和【交付物描述】仅对应【本阶段交付物】，依据【职责匹配】委派。不得将【现状调研】拆为前置任务。
- 【意图传递】忠实传达【开放型要求】与【非开放型要求】。开放部分由承担该任务的团队成员自主决策，禁止预设执行路径。
- 【交接范围】各任务的上下文相互独立，团队成员仅接收【公共上下文】和对应的【任务书】。
- 【交接核对】对照【用户最新输入】及有效上下文，逐项核对任务所需的已知输入是否齐全。禁止脱敏或以说明代替原值。
- 【自包含】写明主体、对象及其关系，禁止指代性表述。时间照录原文。相对时间保留计算基准，禁止补造缺失的年份或日期。引用前序成果时注明可复查位置。
- 【交付要求】交付方式由人员所属角色决定。仅在有明确证据表明【阻塞】导致无法继续执行时，允许保留【未完成项】。
`.trim();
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

function buildAskUserTool() {
  return {
    type: 'function' as const,
    function: {
      name: ASK_USER_TOOL_NAME,
      description: `
# 向用户提问
用于补齐【关键信息缺口】或获取【用户决策】。

## 提问条件（满足任一项）
1. 【指定确认】用户明确要求向其提问或由其确认，已到确认时点且尚无有效答复。必须先提问，禁止为该事项先行调研或委派任务。
2. 【必要澄清】仅用户能补齐且缺失时无法满足交付要求的【关键信息缺口】，必须先提问。按下列条件逐项排除：
  - a.【已指定】按指定依据执行。仅提及其他依据属于【背景信息】，禁止提问是否变更。
  - b.【可确定】依据已知条件推算、由受派人员查明或在【自主决策】范围内确定。
  - c.【可兼容】按适用条件分别说明即可满足交付要求，无需用户预先选定。

## 提问约束
1. 每次仅确认一个独立事项，禁止重复提问。
2. 选项须互斥，明确各自对执行结果的影响。若【已知信息】不足以区分候选对象，须询问识别依据，禁止将这些对象列为选项。
3. 用户自行填写答复时，忠实保留原意，禁止强行归入预设选项。
`.trim(),
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', minLength: 1, description: '【题干】写明决策对象和具体分歧，禁止重复列举选项。' },
          options: {
            type: 'array', minItems: 2,
            items: { type: 'string', minLength: 1 },
            description: '【选项】字符串数组，各项从同一角度直接回答题干。界面已提供自行填写入口。',
          },
        },
        required: ['question', 'options'],
        additionalProperties: false,
      },
    },
  };
}

/** 主智能体工具声明，按项目环境和值守状态构建。 */
export function buildMainTools(target: ExecutionTarget = localTarget, interactive = true) {
  const tools = [
    {
      type: 'function' as const,
      function: {
        name: MAIN_DELEGATE_TOOL_NAME,
        description: buildDelegateExecutorDescription(),
        parameters: buildDelegateToolParameters(target),
      },
    },
    ...(interactive && !isWatchRuntimeRunning() ? [buildAskUserTool()] : []),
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
export async function buildMainSystemPrompt(target: ExecutionTarget = localTarget, conversationId: string, interactive = !isWatchRuntimeRunning()): Promise<string> {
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
  const body = await buildSystemPromptBody(target, resolveConversationDir(conversationId), interactive);
  return body + activeMemorySection;
}
