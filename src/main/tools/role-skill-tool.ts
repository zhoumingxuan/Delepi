/**
 * 人员扩展技能正文和维护规则读取工具
 *
 * 扩展技能资产形态：roles/<人员昵称>/skills/<技能目录>/{skill.yaml,index.md}；
 *   扩展技能标签 = 该技能目录下 skill.yaml 的 name 字段（提示词清单章节由 role-skills 层逐目录解析生成）。
 * 人员定位：唯一来源为 ToolRuntimeContext.memberNickname（由 runDelegatedTask 在委派组装期注入），
 *   模型无法自行指定人员，避免跨人员越权读取。
 * 能力边界：仅读取正文或返回维护规则，不执行技能库变更。
 */

import type { ToolResult } from './result';
import { buildToolResult } from './result';
import type { ToolRuntimeContext } from './runtime-context';
import { readMemberRoleSkill, resolveMemberSkillsDir } from '../modules/skill-system/role-skills';
import { buildSkillMaintenanceRules } from '../modules/executor-agent/skill-maintenance-prompt';

/** 扩展技能读取错误码（固定前缀，便于日志与前端定位） */
const ROLE_SKILL_CODES = {
  PARAMS_INVALID: 'ROLE_SKILL_PARAMS_INVALID',
  MEMBER_MISSING: 'ROLE_SKILL_MEMBER_MISSING',
  NOT_FOUND: 'ROLE_SKILL_NOT_FOUND',
} as const;

function fail(code: string, message: string): ToolResult {
  return buildToolResult({ success: false, code, message });
}

export function readSkillMaintenanceRules(_input: unknown, context: ToolRuntimeContext): ToolResult {
  const nickname = context.memberNickname?.trim();
  if (!nickname) {
    return fail(ROLE_SKILL_CODES.MEMBER_MISSING, '当前任务缺少执行人员昵称，无法定位人员专属技能库');
  }
  return buildToolResult({
    success: true,
    message: '已读取人员扩展技能维护规则',
    data: { content: buildSkillMaintenanceRules(nickname, resolveMemberSkillsDir(nickname)) },
  });
}

/**
 * 读取扩展技能正文：扩展技能标签（skill.yaml 的 name）或技能目录名作为定位键，
 * 目录名精确匹配优先、其次按扩展技能标签匹配；正文为技能目录下 index.md 全文。
 */
export async function roleSkillTool(input: unknown, context: ToolRuntimeContext): Promise<ToolResult> {
  const resolved = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};

  const nickname = typeof context.memberNickname === 'string' ? context.memberNickname.trim() : '';
  if (!nickname) {
    return fail(ROLE_SKILL_CODES.MEMBER_MISSING, '当前任务缺少执行人员昵称（memberNickname），无法定位人员专属技能库');
  }

  const skillName = typeof resolved.skill_name === 'string' ? resolved.skill_name.trim() : '';
  if (!skillName) {
    return fail(ROLE_SKILL_CODES.PARAMS_INVALID, 'skill_name 必填且必须为非空字符串（扩展技能标签或技能目录名）');
  }

  try {
    const { summary, content } = await readMemberRoleSkill(nickname, skillName);
    return buildToolResult({
      success: true,
      code: '',
      message: `已读取扩展技能「${summary.name}」（目录：${summary.dirName}）`,
      data: {
        member_nickname: nickname,
        skill: summary,
        content,
      },
    });
  } catch (error) {
    return fail(ROLE_SKILL_CODES.NOT_FOUND, (error as Error).message);
  }
}
