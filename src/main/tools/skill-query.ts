/**
 * 技能内容查询工具（query_skill）
 * 双端共用执行体：owner 由注册侧固定（executor=执行子智能体 / main=主智能体）。
 */
import { type ToolRuntimeContext } from './runtime-context';
import { buildToolResult, type ToolResult } from './result';
import { ERR_INVALID_ARGUMENT, ERR_OK } from '../constants';
import {
  buildSkillInventory,
  readSkillContent,
  type SkillOwner,
} from '../modules/skill-system/skill-registry';
import { roleSkillTool } from './role-skill-tool';

type SkillQueryInput = {
  skill_tag?: unknown;
};

/** 单个技能块（与单标签返回逐字一致：标题行 + 三重反引号包裹的正文） */
function buildSkillBlock(skillTag: string, content: string): string {
  return [
    `# 技能【${skillTag}】完整内容`,
    '```',
    content,
    '```',
  ].join('\n');
}

/** 入参缺失类错误（未提供 / 空字符串 / 空数组共用同一文案；数组可用性说明为本次新增） */
function buildMissingTagResult(): ToolResult {
  return buildToolResult({
    success: false,
    code: ERR_INVALID_ARGUMENT,
    message: 'skill_tag 缺失（未提供），期望为技能清单内的技能标签字符串或字符串数组',
  });
}

/** 数组元素非法（非字符串 / 空白字符串）错误 */
function buildInvalidItemResult(index: number, reason: string): ToolResult {
  return buildToolResult({
    success: false,
    code: ERR_INVALID_ARGUMENT,
    message: `skill_tag 数组第 ${index + 1} 项${reason}，期望为技能清单内的技能标签字符串`,
  });
}

/**
 * 技能内容查询工具（query_skill）执行体：owner 由注册侧固定（executor=执行子智能体 / main=主智能体），双端共用本实现。
 * 返回技能完整内容（技能模板全文）与该技能适用条件，供模型按需遵守。
 * 入参形态：单个字符串（主智能体侧既有形态，逐字保留原行为）或字符串数组（执行者侧批量形态，按入参顺序逐块返回）。
 */
export async function skillQuery(
  input: unknown,
  _context: ToolRuntimeContext,
  owner: SkillOwner = 'executor',
): Promise<ToolResult> {
  const args = (input ?? {}) as SkillQueryInput;
  const rawSkillTag = args.skill_tag;

  let skillTags: string[];
  if (Array.isArray(rawSkillTag)) {
    if (rawSkillTag.length === 0) {
      return buildMissingTagResult();
    }
    const collected: string[] = [];
    for (let index = 0; index < rawSkillTag.length; index += 1) {
      const item: unknown = rawSkillTag[index] as unknown;
      if (typeof item !== 'string') {
        return buildInvalidItemResult(
          index,
          `不是字符串（实际类型：${item === null ? 'null' : typeof item}）`,
        );
      }
      const tag = item.trim();
      if (!tag) {
        return buildInvalidItemResult(index, '为空字符串');
      }
      collected.push(tag);
    }
    skillTags = collected;
  } else {
    const skillTag = typeof rawSkillTag === 'string' ? rawSkillTag.trim() : '';
    if (!skillTag) {
      return buildMissingTagResult();
    }
    skillTags = [skillTag];
  }

  const allowed = new Set((await buildSkillInventory(owner)).map((entry) => entry.技能标签));
  const inventoryText = [...allowed].join('、');
  for (const skillTag of skillTags) {
    if (!allowed.has(skillTag)) {
      return buildToolResult({
        success: false,
        code: ERR_INVALID_ARGUMENT,
        message: `技能标签「${skillTag}」不在当前智能体技能清单内，允许值：${inventoryText}`,
      });
    }
  }

  const blocks: string[] = [];
  for (const skillTag of skillTags) {
    const result = await readSkillContent(owner, skillTag);
    if (!result.ok) {
      return buildToolResult({
        success: false,
        code: ERR_INVALID_ARGUMENT,
        message: result.error,
      });
    }
    blocks.push(buildSkillBlock(skillTag, result.content));
  }

  return buildToolResult({
    success: true,
    code: ERR_OK,
    message: blocks.join('\n\n'),
  });
}

export async function executorSkillQuery(
  input: unknown,
  context: ToolRuntimeContext,
): Promise<ToolResult> {
  const args = (input ?? {}) as { skill_scope?: unknown; skill_names?: unknown };
  const rawScope = args.skill_scope;
  const scope = typeof rawScope === 'string' ? rawScope.trim() : '';

  if (scope !== '基础技能' && scope !== '扩展技能') {
    const hasValue = rawScope !== undefined && rawScope !== null && String(rawScope).trim() !== '';
    return buildToolResult({
      success: false,
      code: ERR_INVALID_ARGUMENT,
      message: hasValue
        ? `skill_scope 当前值 ${JSON.stringify(rawScope)} 不在允许范围 [基础技能、扩展技能]`
        : 'skill_scope 缺失（未提供），期望为以下之一：[基础技能、扩展技能]',
    });
  }

  const rawSkillNames = args.skill_names;
  if (!Array.isArray(rawSkillNames)) {
    return buildToolResult({
      success: false,
      code: ERR_INVALID_ARGUMENT,
      message:
        rawSkillNames === undefined || rawSkillNames === null
          ? 'skill_names 缺失（未提供），期望为技能名称字符串数组，且至少包含 1 项'
          : `skill_names 必须是技能名称字符串数组（实际类型：${typeof rawSkillNames}），不接受单个字符串或其他类型`,
    });
  }

  if (rawSkillNames.length === 0) {
    return buildToolResult({
      success: false,
      code: ERR_INVALID_ARGUMENT,
      message: 'skill_names 为空数组，期望至少包含 1 个技能名称',
    });
  }

  const skillNames: string[] = [];
  for (let index = 0; index < rawSkillNames.length; index += 1) {
    const item: unknown = rawSkillNames[index] as unknown;
    if (typeof item !== 'string') {
      return buildToolResult({
        success: false,
        code: ERR_INVALID_ARGUMENT,
        message: `skill_names 第 ${index + 1} 项不是字符串（实际类型：${item === null ? 'null' : typeof item}）`,
      });
    }
    const skillName = item.trim();
    if (!skillName) {
      return buildToolResult({
        success: false,
        code: ERR_INVALID_ARGUMENT,
        message: `skill_names 第 ${index + 1} 项为空白字符串，期望为非空技能名称`,
      });
    }
    skillNames.push(skillName);
  }

  if (scope === '基础技能') {
    return skillQuery({ skill_tag: skillNames }, context, 'executor');
  }

  const blocks: string[] = [];
  for (const skillName of skillNames) {
    const single = await roleSkillTool({ skill_name: skillName }, context);
    if (!single.success) {
      return single;
    }
    const payload = single.data;
    if (typeof payload !== 'object' || payload === null || typeof payload.content !== 'string') {
      return buildToolResult({
        success: false,
        code: ERR_INVALID_ARGUMENT,
        message: `扩展技能「${skillName}」读取结果未包含技能正文（content），无法作为批量结果返回`,
      });
    }
    blocks.push(buildSkillBlock(skillName, payload.content));
  }

  return buildToolResult({
    success: true,
    code: ERR_OK,
    message: blocks.join('\n\n'),
  });
}
