/**
 * 智能体相关常量
 * 归集自 executor-agent.ts、executor-structured-payload.ts、main-agent.ts、title-generation.ts
 */

import path from 'node:path';

import { app } from 'electron';

import { ROLES_DIR_NAME, SCRIPTS_TOOLS_DIR_NAME } from './paths';

// ============================================================
// 工作流模板
// ============================================================

/** 自定义技能标签数量上限（不含内置11项：主智能体2项＋执行子智能体9项） */
export const CUSTOM_TASK_TAG_LIMIT = 16;

/** 单个自定义模板最大字符数（与内置最大模板同量级，防上下文 token 膨胀） */
export const CUSTOM_TEMPLATE_MAX_LENGTH = 16000;

/** 执行子智能体技能目录（生产：打包 resources/skills；开发：项目根 skills；仅承载执行子智能体九项技能） */
export const EXECUTOR_WORKER_SKILLS_DIR = path.join(
  app.isPackaged ? process.resourcesPath : process.cwd(),
  'skills',
);

/** 主智能体技能目录（生产：打包 resources/main-skills；开发：项目根 main-skills；仅承载主智能体两项技能） */
export const MAIN_AGENT_SKILLS_DIR = path.join(
  app.isPackaged ? process.resourcesPath : process.cwd(),
  'main-skills',
);

/** 执行子智能体经验库根目录（生产/开发统一：app.getPath('userData')/script-tools；
 * userData 不被卸载器删除（重装不覆盖治本；旧载体由 index.ts 启动期一次性迁移到本新位置，
 * 迁移只增不删、源保留）；EXECUTOR_WORKER_SKILLS_DIR 仍为随包分发只读内容保持不变 */
export const SCRIPTS_TOOLS_DIR = path.join(
  app.getPath('userData'),
  SCRIPTS_TOOLS_DIR_NAME,
);

/** 经验工具库目录数量上限（超出时扫描期自动剔除创建时间最旧的工具） */
export const MAX_SCRIPT_TOOLS = 32;

/** 人员专属技能库：源码模板根目录（开发=<cwd>/src/main/resources/roles；打包=<resourcesPath>/roles；只读种子） */
export const ROLE_SKILLS_TEMPLATE_ROOT_DIR = path.join(
  app.isPackaged ? process.resourcesPath : path.join(process.cwd(), 'src', 'main', 'resources'),
  ROLES_DIR_NAME,
);

/** 人员专属技能库：运行时可写根目录（统一落 userData，重装不覆盖、卸载不删除） */
export const ROLE_SKILLS_RUNTIME_ROOT_DIR = path.join(
  app.getPath('userData'),
  ROLES_DIR_NAME,
);

/** 人员目录名/技能目录名最大长度（控制 Windows MAX_PATH 余量） */
export const ROLE_DIR_NAME_MAX_LENGTH = 64;

/** 工具进度名称映射 */
export const EXECUTOR_TOOL_PROGRESS_NAMES: Record<string, string> = {
  inspect_media: '视觉识别',
  run_with_python: 'Python 脚本执行',
  read_file: '文件读取',
  run_shell: '命令行执行',
  fs_search: '文件系统搜索',
  fs_list: '目录列表',
  fs_stat: '路径详情',
  use_script_tool: '经验工具库调用',
  fs_append_text: '文本追加',
  query_skill: '技能查询',
};

/**
 * 工具进度名解析（函数式查找——内置映射 + 动态工具三级回退）。
 * 内置工具（dynamicToolMeta 为 null/undefined）：EXECUTOR_TOOL_PROGRESS_NAMES[toolName] ?? toolName，
 *   行为与直查映射等价。
 * 动态工具三级回退：manifest.progressName → displayName → 工具 name（displayName 为 manifest
 *   必填项保证回退链终点非空）。
 */
export function resolveExecutorToolProgressDisplayName(
  toolName: string,
  dynamicToolMeta?: { progressName?: string; displayName?: string } | null,
): string {
  if (dynamicToolMeta) {
    return dynamicToolMeta.progressName || dynamicToolMeta.displayName || toolName;
  }
  return EXECUTOR_TOOL_PROGRESS_NAMES[toolName] ?? toolName;
}

// ============================================================
// 执行子智能体
// ============================================================


/** 委派参数校验失败重试上限（主智能体当轮重生成，超限走 MAIN_AGENT_ERROR_EVENT 终止） */
export const DELEGATE_ARGUMENTS_RETRY_LIMIT = 3;



// ============================================================
// 主智能体
// ============================================================

/** 对话标题最大长度 */
export const MAX_CONVERSATION_TITLE_LENGTH = 28;

// ============================================================
// 最终输出协议解析
// ============================================================

/** JSON 代码块起始标记 */
export const JSON_CODE_BLOCK_START = '```json';

/** JSON 代码块结束标记 */
export const JSON_CODE_BLOCK_END = '```';

// ============================================================
// 交付类型判断用常量
// ============================================================

/** 图片交付类型 */
export const DELIVERY_TYPE_IMAGE = '图片';

/** 文件链接交付类型 */
export const DELIVERY_TYPE_FILE_LINK = '文件链接';


/** 方案交付类型 */
export const DELIVERY_TYPE_PLAN = '方案';

/** 简报交付类型 */
export const DELIVERY_TYPE_RESEARCH_REPORT = '简报';

/** 线索集合交付类型 */
export const DELIVERY_TYPE_CLUE_COLLECTION = '线索集合';
/** 权威结论交付类型 */
export const DELIVERY_TYPE_AUTHORITATIVE_CONCLUSION = '权威结论';
/** 图片交付类型对应的文件路径字段名 */
export const IMAGE_FILES_FIELD_NAME = 'image_files';

/** 图片交付类型对应的 FILE URL 字段名 */

/** 文件链接交付类型对应的文件路径字段名 */
export const LOCAL_FILES_FIELD_NAME = 'local_files';

/** 文件链接交付类型对应的 FILE URL 字段名 */
export const FILE_URLS_FIELD_NAME = 'can_openfile_url';


// ============================================================
// 交付类型 / 技能标签（统一定义）
// 


// ============================================================

/** 内置技能标签（主智能体2项＋执行子智能体9项，只读锁定：一字不动、不可删除；内置模板映射不可被自定义覆盖） */
export const BUILTIN_TASK_TAGS = [
  '问题诊断',
  '方案设计',
  '自动化交互',
  '用例编写',
  '用例执行',
  '执行变更',
  '调查研究',
  '视觉设计',
  '文书编写',
  '思路设计',
  '推理分析',
] as const;

/** 内置技能归属分组（非开放要求：禁止调整划分或引入第三类归属；owner 仅存在于代码常量与自定义元数据，不落入模板/yaml 数据文件） */
export const BUILTIN_MAIN_TASK_TAGS = ['思路设计', '推理分析'] as const;
export const BUILTIN_EXECUTOR_TASK_TAGS = [
  '问题诊断',
  '自动化交互',
  '用例编写',
  '用例执行',
  '执行变更',
  '调查研究',
  '文书编写',
  '方案设计',
  '视觉设计',
] as const;

/** 归属类型（主/子二值；shared/types/config.ts 中 CustomSkillTag.owner 复用同名语义） */
export type SkillOwnerScope = 'main' | 'executor';

/** 运行时链使用的宽化标签名（内置∪自定义）；内置模板映射 Record 的类型级锁定由内置标签常量字面量联合（BUILTIN_MAIN_TASK_TAGS / BUILTIN_EXECUTOR_TASK_TAGS）承担 */
export type TaskTagName = string;

/** 兼容别名（既有导出消费兼容；语义=内置只读标签集合） */
export const TASK_TAGS = BUILTIN_TASK_TAGS;

/** 执行子智能体交付类型 */
export const EXECUTOR_DELIVERY_TYPES = [
  '线索集合',
  '简报',
  '权威结论',
  '方案',
  '文件链接',
  '图片',
] as const;
export type ExecutorDeliveryType = (typeof EXECUTOR_DELIVERY_TYPES)[number];


/** 内置任务标签集合（O(1) 查找；只读锁定=内置11项，用于自定义重名校验；TASK_TAG_SET 保持内置 11 项全集用于跨侧重名校验，放行集合按 owner 分组取值） */
export const TASK_TAG_SET: ReadonlySet<string> = new Set<string>(BUILTIN_TASK_TAGS);

/**
 * 合并层取值函数（必须声明归属）：按 owner 分组的内置集合 ∪ 归属匹配的启用自定义技能标签（放行链三关统一数据源）。
 * owner='main' 取 BUILTIN_MAIN_TASK_TAGS（2 项），否则取 BUILTIN_EXECUTOR_TASK_TAGS（9 项），以此作为返回值起始内容。
 * 自定义条目归属：owner 字段严格等于 'main' 时归 main，其余一切情形（缺失/非字符串/'executor'/非法值）一律归 executor；
 * 条目归属与入参 owner 不相等则跳过。内置优先且内置名占用不可被自定义覆盖；停用（enabled=false）标签不进入放行链；自动去重。
 * TASK_TAG_SET 保持内置 11 项全集用于跨侧重名校验，放行集合按 owner 分组取值。
 * customSkillTags 形参按结构最小约定收窄（避免常量层依赖 config 模块）。
 */
export function getAllTaskTags(
  owner: SkillOwnerScope,
  customSkillTags?: ReadonlyArray<{ name?: unknown; enabled?: unknown; owner?: unknown }>,
): string[] {
  const merged: string[] = [
    ...(owner === 'main' ? BUILTIN_MAIN_TASK_TAGS : BUILTIN_EXECUTOR_TASK_TAGS),
  ];
  if (!Array.isArray(customSkillTags)) {
    return merged;
  }
  for (const item of customSkillTags) {
    // 归属判定：条目 owner 严格等于 'main' 时归 main，其余一切情形（缺失/非字符串/'executor'/非法值）一律归 executor。
    const itemOwner: SkillOwnerScope =
      (item as { owner?: unknown }).owner === 'main' ? 'main' : 'executor';
    if (itemOwner !== owner) {
      continue;
    }
    const name = item && typeof (item as { name?: unknown }).name === 'string'
      ? (item as { name: string }).name.trim()
      : '';
    if (!name || TASK_TAG_SET.has(name) || merged.includes(name)) {
      continue;
    }
    if ((item as { enabled?: unknown }).enabled === false) {
      continue;
    }
    merged.push(name);
  }
  return merged;
}

/** 已知交付类型集合（性能优化：O(1) 查找） */
export const EXECUTOR_DELIVERY_TYPE_SET: ReadonlySet<string> = new Set<string>(EXECUTOR_DELIVERY_TYPES);

// ============================================================
// 团队成员（team_members）
// ============================================================

/**
 * team_members.role_type 取值→角色（int 枚举；取值顺序与内联 SCHEMA_SQL / TEAM_MEMBERS_DDL 注释逐字一致：
 * 1=执行者、2=审核者、3=研究者、4=实验员、5=设计师。仅代码级取值约定，不落 CHECK 约束、不建索引）
 */
export const TEAM_MEMBER_ROLE_TYPE_LABELS = {
  1: '执行者',
  2: '审核者',
  3: '研究者',
  4: '实验员',
  5: '设计师',
} as const;

/** team_members.role_type 取值联合类型（1 | 2 | 3 | 4 | 5，键集与 TEAM_MEMBER_ROLE_TYPE_LABELS 同源） */
export type TeamMemberRoleType = keyof typeof TEAM_MEMBER_ROLE_TYPE_LABELS;
