/**
 * 人员专属技能库（roles/<人员昵称>/skills/<技能>/{skill.yaml,index.md}）
 *
 * 设计要点：
 * 1. 双载体：源码模板目录（随包分发、只读种子）+ 运行时可写目录（userData，重装不覆盖）。
 *    - 模板根：开发态 <cwd>/src/main/resources/roles；打包态 <resourcesPath>/roles。
 *    - 运行根：统一 app.getPath('userData')/roles，永不落安装目录。
 * 2. 同步策略：只补缺失技能目录，绝不覆盖运行时已有内容（运行时优先，避免重装/升级冲掉沉淀）。
 * 3. 技能文件：skill.yaml（name/applicable_conditions/created_at/updated_at 四字段）+ index.md（正文）。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import * as yaml from 'js-yaml';

import {
  ROLE_DIR_NAME_MAX_LENGTH,
  ROLE_SKILLS_RUNTIME_ROOT_DIR,
  ROLE_SKILLS_TEMPLATE_ROOT_DIR,
  ROLE_SKILL_BODY_FILE_NAME,
  ROLE_SKILL_META_FILE_NAME,
  ROLE_SKILLS_DIR_NAME,
} from '../../constants';
import { sanitizeFilename } from '../../utils/storage-paths';
import { buildSkillInventory } from './skill-registry';

// ============================================================
// 类型
// ============================================================

/** skill.yaml 元信息（四字段；清单读取的唯一结构） */
export type RoleSkillMeta = {
  name: string;
  applicableConditions: string;
  createdAt: string;
  updatedAt: string;
};

/** 技能清单条目（对外唯一形态；不携带正文，正文经 readMemberRoleSkill 单独读取） */
export type RoleSkillSummary = {
  dirName: string;
  name: string;
  applicableConditions: string;
  skillDir: string;
};

/** 改名合并时被保留并重命名的技能目录（目标已存在同名技能 → 追加确定性后缀，内容原样保留） */
export type MemberRoleRenamedSkill = {
  fromDirName: string;
  toDirName: string;
};

/** 人员目录改名结果 */
export type MemberRoleDirRenameResult = {
  action: 'renamed' | 'merged' | 'skipped_missing_source' | 'skipped_same_path';
  fromDir: string;
  toDir: string;
  movedSkillCount: number;
  /** 合并时因同名冲突被重命名的技能清单（未发生冲突时为空数组） */
  renamedSkills: MemberRoleRenamedSkill[];
};

// ============================================================
// 目录名生成与安全校验
// ============================================================

/** 目录名哈希后缀长度（昵称经 sanitize 后变化、或含 ASCII 字母时追加，规避大小写不敏感碰撞） */
const ROLE_NAME_HASH_LENGTH = 8;

/** Windows/POSIX 均禁止出现在单段目录名中的字符 */
const UNSAFE_DIR_NAME_PATTERN = /[\\/:*?"<>|\x00-\x1f]/;

/** 保留目录名（禁止作为人员目录或技能目录名） */
const RESERVED_DIR_NAMES: ReadonlySet<string> = new Set(['.', '..']);

function hashText(value: string): string {
  return createHash('sha1').update(value, 'utf8').digest('hex').slice(0, ROLE_NAME_HASH_LENGTH);
}

/** 单段目录名净化：非法字符转 _、空白转 _、去首尾下划线；空值回落 fallback */
function sanitizeDirName(raw: string, fallback: string): string {
  const base = sanitizeFilename(raw)
    .replace(/\s+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
  return base || fallback;
}

/**
 * 人员昵称 → 人员目录名（确定性映射，无全局状态）。
 * - 中文昵称（无非法字符、无空白、长度 ≤64、无 ASCII 字母）原样使用，如「虎鲸小汐」；
 * - 其余情形（含空格/非法字符/超长/含 ASCII 字母）追加 8 位 sha1 后缀，规避大小写不敏感文件系统碰撞；
 * - 空昵称回落 'member'。
 */
export function buildMemberRoleDirName(nickname: unknown): string {
  const raw = typeof nickname === 'string' ? nickname.trim() : '';
  if (!raw) {
    return 'member';
  }
  const base = sanitizeDirName(raw, 'member');
  const needsSuffix = base !== raw || base.length > ROLE_DIR_NAME_MAX_LENGTH || /[a-zA-Z]/.test(raw);
  if (!needsSuffix) {
    return base;
  }
  const suffix = `-${hashText(raw)}`;
  return `${base.slice(0, Math.max(1, ROLE_DIR_NAME_MAX_LENGTH - suffix.length))}${suffix}`;
}

/** 改名合并时同名技能目录的重命名后缀（确定性：-merged、-merged-2、-merged-3 …） */
const MERGED_SKILL_DIR_NAME_SUFFIX = '-merged';

/** 重命名候选名最多尝试次数（全部被占用即判定异常，回滚并抛错，绝不丢弃源技能） */
const MERGED_SKILL_DIR_NAME_MAX_ATTEMPTS = 1000;

/**
 * 目标目录已存在同名技能时，为源技能目录生成不冲突的新目录名。
 * - 规则：<原目录名截断至 (64 - 后缀长度)> + "-merged"（冲突则 -merged-2 / -merged-3 …）；
 * - 确定性：同一目标目录状态下结果稳定，不含时间戳或随机数；
 * - 候选名必须通过目录名安全闸门且目标不存在，否则继续递增后缀；全部占用则抛错（由调用方回滚）。
 */
function buildMergedSkillDirName(baseDirName: string, targetSkillsDir: string): string {
  for (let attempt = 0; attempt < MERGED_SKILL_DIR_NAME_MAX_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 0
      ? MERGED_SKILL_DIR_NAME_SUFFIX
      : `${MERGED_SKILL_DIR_NAME_SUFFIX}-${attempt + 1}`;
    const candidate = `${baseDirName.slice(0, Math.max(1, ROLE_DIR_NAME_MAX_LENGTH - suffix.length))}${suffix}`;
    if (isSafeRoleDirName(candidate) && !existsSync(path.join(targetSkillsDir, candidate))) {
      return candidate;
    }
  }
  throw new Error(`技能目录「${baseDirName}」合并重命名失败：无法生成不冲突的目录名`);
}

/** 目录名合法性闸门（禁止路径逃逸：拒绝分隔符、..、保留名、超长、首尾空白） */
export function isSafeRoleDirName(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= ROLE_DIR_NAME_MAX_LENGTH
    && !RESERVED_DIR_NAMES.has(value)
    && !UNSAFE_DIR_NAME_PATTERN.test(value)
    && value.trim() === value
  );
}

// ============================================================
// 路径解析（运行时路径的唯一决定点）
// ============================================================

/** 源码模板根目录（只读种子；开发态=src/main/resources/roles，打包态=resources/roles） */
export function resolveRoleSkillsTemplateRootDir(): string {
  return ROLE_SKILLS_TEMPLATE_ROOT_DIR;
}

/** 运行时可写根目录（统一 userData/roles；重装不覆盖、卸载不删除） */
export function resolveRoleSkillsRuntimeRootDir(): string {
  return ROLE_SKILLS_RUNTIME_ROOT_DIR;
}

/** 人员目录绝对路径：<运行根>/<人员目录名> */
export function resolveMemberRoleDir(nickname: unknown): string {
  return path.join(ROLE_SKILLS_RUNTIME_ROOT_DIR, buildMemberRoleDirName(nickname));
}

/** 人员技能目录绝对路径：<运行根>/<人员目录名>/skills */
export function resolveMemberSkillsDir(nickname: unknown): string {
  return path.join(resolveMemberRoleDir(nickname), ROLE_SKILLS_DIR_NAME);
}

// ============================================================
// skill.yaml 读取
// ============================================================

/** 解析 skill.yaml：name 缺失或为空串时返回 null（视为非法技能目录）；applicable_conditions 允许缺失或为空串（缺失时置为空字符串）；createdAt/updatedAt 允许为空串 */
async function readRoleSkillMeta(metaPath: string): Promise<RoleSkillMeta | null> {
  let text: string;
  try {
    text = await readFile(metaPath, 'utf-8');
  } catch {
    return null;
  }
  try {
    const doc = yaml.load(text) as Record<string, unknown> | null;
    if (!doc || typeof doc !== 'object') {
      return null;
    }
    const name = typeof doc.name === 'string' ? doc.name.trim() : '';
    const applicableConditions = typeof doc.applicable_conditions === 'string' ? doc.applicable_conditions.trim() : '';
    if (!name) {
      return null;
    }
    return {
      name,
      applicableConditions,
      createdAt: typeof doc.created_at === 'string' ? doc.created_at : '',
      updatedAt: typeof doc.updated_at === 'string' ? doc.updated_at : '',
    };
  } catch {
    return null;
  }
}

// ============================================================
// 模板同步与目录生命周期
// ============================================================

/** 拷贝模板技能目录到运行时：只补缺失项，已存在一律跳过（运行时优先） */
async function copyMissingSkillDirs(
  templateSkillsDir: string,
  runtimeSkillsDir: string,
): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(templateSkillsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  await mkdir(runtimeSkillsDir, { recursive: true });
  let copied = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeRoleDirName(entry.name)) {
      continue;
    }
    const source = path.join(templateSkillsDir, entry.name);
    const target = path.join(runtimeSkillsDir, entry.name);
    if (existsSync(target)) {
      continue;
    }
    try {
      await cp(source, target, { recursive: true, force: false, errorOnExist: true });
      copied += 1;
    } catch (error) {
      console.warn(`[role-skills] 模板技能同步失败（跳过不阻断）: ${source} -> ${target}, ${(error as Error).message}`);
    }
  }
  return copied;
}

/** 单个人员：模板技能目录 → 运行时技能目录（只补缺失） */
async function syncMemberSkillsFromTemplate(nickname: unknown): Promise<number> {
  const templateSkillsDir = path.join(
    ROLE_SKILLS_TEMPLATE_ROOT_DIR,
    buildMemberRoleDirName(nickname),
    ROLE_SKILLS_DIR_NAME,
  );
  return copyMissingSkillDirs(templateSkillsDir, resolveMemberSkillsDir(nickname));
}

/** 启动期全量同步：遍历模板 roles 下每个人员目录，只补运行时缺失的技能目录 */
export async function syncAllRoleSkillsFromTemplate(): Promise<{
  templateRootDir: string;
  runtimeRootDir: string;
  copiedSkillCount: number;
}> {
  let roleEntries: Dirent[];
  try {
    roleEntries = await readdir(ROLE_SKILLS_TEMPLATE_ROOT_DIR, { withFileTypes: true });
  } catch {
    return {
      templateRootDir: ROLE_SKILLS_TEMPLATE_ROOT_DIR,
      runtimeRootDir: ROLE_SKILLS_RUNTIME_ROOT_DIR,
      copiedSkillCount: 0,
    };
  }
  let copiedSkillCount = 0;
  for (const roleEntry of roleEntries) {
    if (!roleEntry.isDirectory() || !isSafeRoleDirName(roleEntry.name)) {
      continue;
    }
    copiedSkillCount += await copyMissingSkillDirs(
      path.join(ROLE_SKILLS_TEMPLATE_ROOT_DIR, roleEntry.name, ROLE_SKILLS_DIR_NAME),
      path.join(ROLE_SKILLS_RUNTIME_ROOT_DIR, roleEntry.name, ROLE_SKILLS_DIR_NAME),
    );
  }
  return {
    templateRootDir: ROLE_SKILLS_TEMPLATE_ROOT_DIR,
    runtimeRootDir: ROLE_SKILLS_RUNTIME_ROOT_DIR,
    copiedSkillCount,
  };
}

/** 确保单个人员的 skills 目录存在，并补齐模板技能（新增人员/启动期调用） */
export async function ensureMemberSkillsDir(nickname: unknown): Promise<string> {
  const skillsDir = resolveMemberSkillsDir(nickname);
  await mkdir(skillsDir, { recursive: true });
  await syncMemberSkillsFromTemplate(nickname);
  return skillsDir;
}

/** 批量确保：逐个人员创建目录，单个失败不阻断其余（返回成功/失败计数） */
export async function ensureAllMemberRoleSkillsDirs(
  nicknames: readonly string[],
): Promise<{ ensured: number; failed: number }> {
  let ensured = 0;
  let failed = 0;
  for (const nickname of nicknames) {
    try {
      await ensureMemberSkillsDir(nickname);
      ensured += 1;
    } catch (error) {
      failed += 1;
      console.warn(`[role-skills] 人员技能目录创建失败（跳过不阻断）: ${nickname}, ${(error as Error).message}`);
    }
  }
  return { ensured, failed };
}

/** 人员删除策略：保留技能目录（沉淀资产不可逆；同名人员重建时自动复用） */
export function retainMemberRoleDir(nickname: unknown): { dir: string; retained: boolean } {
  const dir = resolveMemberRoleDir(nickname);
  return { dir, retained: existsSync(dir) };
}

/**
 * 人员改名：旧目录 → 新目录。
 * - 新目录不存在：整目录 rename（同卷原子）；
 * - 新目录已存在：逐个迁移技能目录；目标已存在同名技能时，把源技能目录重命名为
 *   「<原目录名>-merged」（仍冲突则 -merged-2 / -merged-3 …），内容原样保留、不覆盖目标版本、不删除源版本；
 *   全部迁移完成后删除旧目录，返回 renamedSkills 列出被重命名的技能清单；
 * - 旧目录不存在：仅确保新目录 skills 存在。
 */
export async function renameMemberRoleDir(
  oldNickname: unknown,
  newNickname: unknown,
): Promise<MemberRoleDirRenameResult> {
  const fromDir = resolveMemberRoleDir(oldNickname);
  const toDir = resolveMemberRoleDir(newNickname);
  const base = { fromDir, toDir };
  if (path.resolve(fromDir) === path.resolve(toDir)) {
    return { ...base, action: 'skipped_same_path', movedSkillCount: 0, renamedSkills: [] };
  }
  if (!existsSync(fromDir)) {
    await mkdir(path.join(toDir, ROLE_SKILLS_DIR_NAME), { recursive: true });
    return { ...base, action: 'skipped_missing_source', movedSkillCount: 0, renamedSkills: [] };
  }
  await mkdir(ROLE_SKILLS_RUNTIME_ROOT_DIR, { recursive: true });
  if (!existsSync(toDir)) {
    await rename(fromDir, toDir);
    await mkdir(path.join(toDir, ROLE_SKILLS_DIR_NAME), { recursive: true });
    return { ...base, action: 'renamed', movedSkillCount: 0, renamedSkills: [] };
  }

  const sourceSkillsDir = path.join(fromDir, ROLE_SKILLS_DIR_NAME);
  const targetSkillsDir = path.join(toDir, ROLE_SKILLS_DIR_NAME);
  await mkdir(targetSkillsDir, { recursive: true });
  let movedSkillCount = 0;
  const renamedSkills: MemberRoleRenamedSkill[] = [];
  const migrated: Array<{ fromDir: string; toDir: string }> = [];
  let entries: Dirent[] = [];
  try {
    entries = await readdir(sourceSkillsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  try {
    for (const entry of entries) {
      if (!entry.isDirectory() || !isSafeRoleDirName(entry.name)) {
        continue;
      }
      const sourceSkillDir = path.join(sourceSkillsDir, entry.name);
      let targetDirName = entry.name;
      let targetSkillDir = path.join(targetSkillsDir, targetDirName);
      if (existsSync(targetSkillDir)) {
        // 同名冲突：源技能不丢弃、不覆盖目标版本，改为以确定性后缀保留源技能目录
        targetDirName = buildMergedSkillDirName(entry.name, targetSkillsDir);
        targetSkillDir = path.join(targetSkillsDir, targetDirName);
        renamedSkills.push({ fromDirName: entry.name, toDirName: targetDirName });
      }
      await rename(sourceSkillDir, targetSkillDir);
      migrated.push({ fromDir: sourceSkillDir, toDir: targetSkillDir });
      movedSkillCount += 1;
    }
  } catch (error) {
    // 回滚：把本次已迁入目标目录的技能目录全部迁回源目录，避免半迁移与技能丢失
    for (const moved of migrated.slice().reverse()) {
      await rename(moved.toDir, moved.fromDir).catch(() => undefined);
    }
    throw error;
  }
  await rm(fromDir, { recursive: true, force: true });
  return { ...base, action: 'merged', movedSkillCount, renamedSkills };
}

// ============================================================
// 技能清单与技能正文读取
// ============================================================

/** 扫描人员技能清单：收录 skill.yaml 与 index.md 同时齐备且元信息合法的目录（name 非空；applicable_conditions 允许为空，如实以空字符串收录） */
export async function listMemberRoleSkills(nickname: unknown): Promise<RoleSkillSummary[]> {
  const skillsDir = resolveMemberSkillsDir(nickname);
  let entries: Dirent[];
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const summaries: RoleSkillSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeRoleDirName(entry.name)) {
      continue;
    }
    const skillDir = path.join(skillsDir, entry.name);
    const meta = await readRoleSkillMeta(path.join(skillDir, ROLE_SKILL_META_FILE_NAME));
    if (!meta) {
      continue;
    }
    if (!existsSync(path.join(skillDir, ROLE_SKILL_BODY_FILE_NAME))) {
      continue;
    }
    summaries.push({
      dirName: entry.name,
      name: meta.name,
      applicableConditions: meta.applicableConditions,
      skillDir,
    });
  }
  summaries.sort((a, b) => a.dirName.localeCompare(b.dirName, 'zh-Hans-CN'));
  return summaries;
}

/** 读取单个技能（按目录名精确匹配优先，其次按技能名称匹配） */
export async function readMemberRoleSkill(
  nickname: unknown,
  skillNameOrDirName: string,
): Promise<{ summary: RoleSkillSummary; content: string }> {
  const target = typeof skillNameOrDirName === 'string' ? skillNameOrDirName.trim() : '';
  if (!target) {
    throw new Error('技能名称不能为空');
  }
  const summaries = await listMemberRoleSkills(nickname);
  const matched = summaries.find((item) => item.dirName === target)
    ?? summaries.find((item) => item.name === target);
  if (!matched) {
    throw new Error(`技能「${target}」不存在`);
  }
  const content = await readFile(path.join(matched.skillDir, ROLE_SKILL_BODY_FILE_NAME), 'utf-8');
  return { summary: matched, content };
}

// ============================================================
// 系统提示词清单章节
// ============================================================

/** 系统提示词清单条目（每个技能条目成对呈现两个字段；键名逐字锁定，禁止任何变体写法） */
type SkillInventoryPromptEntry = {
  技能名称: string;
  适用条件: string;
};

/**
 * 基础技能适用条件取值：直接沿用既有技能注册表取值与回退链路
 * （userData 覆写 skill.yaml → 归属内置目录 skill.yaml → 注册表 description；该链路逐候选容错、永不抛错）。
 * 只按调用方传入的标签逐个查表，绝不扩大技能集合；链路完全取不到值时不出现在映射里（调用侧如实留空）。
 */
async function resolveBaseSkillConditions(baseSkillNames: string[]): Promise<Map<string, string>> {
  const conditions = new Map<string, string>();
  if (!baseSkillNames.length) {
    return conditions;
  }
  for (const entry of await buildSkillInventory('executor')) {
    if (!conditions.has(entry.技能标签)) {
      conditions.set(entry.技能标签, entry.适用条件);
    }
  }
  return conditions;
}

/** 清单条目渲染文本：JSON 对象数组；空清单保持 `- 无` */
function buildSkillInventoryEntriesText(entries: SkillInventoryPromptEntry[]): string {
  return entries.length ? JSON.stringify(entries) : '- 无';
}

/**
 * 构建技能清单注入文本：返回技能目录绝对路径 + 清单章节（基础技能清单与人员扩展技能清单同段，空清单也返回章节）。
 * 每个技能条目以 JSON 对象成对呈现「技能名称」「适用条件」两字段；基础技能适用条件取既有技能注册表真实元数据
 * （userData 覆写 skill.yaml → 归属内置目录 skill.yaml → 注册表 description），取不到值如实留空。
 * 任一异常按空清单降级（不阻断委派任务）。
 */
export async function buildExecutorSkillInventorySection(
  nickname: unknown,
  baseSkillNames: string[],
): Promise<{ dirText: string; sectionText: string }> {
  const trimmed = typeof nickname === 'string' ? nickname.trim() : '';
  let skills: RoleSkillSummary[] = [];
  if (trimmed) {
    try {
      await ensureMemberSkillsDir(trimmed);
      skills = await listMemberRoleSkills(trimmed);
    } catch (error) {
      console.warn(`[role-skills] 读取人员专属技能清单失败（按空清单降级）: ${trimmed}, ${(error as Error).message}`);
    }
  }
  const baseSkillConditions = await resolveBaseSkillConditions(baseSkillNames);
  const baseSkillEntries: SkillInventoryPromptEntry[] = baseSkillNames.map((name) => ({
    技能名称: name,
    适用条件: baseSkillConditions.get(name) ?? '',
  }));
  const roleSkillEntries: SkillInventoryPromptEntry[] = skills.map((item) => ({
    技能名称: item.name,
    适用条件: item.applicableConditions,
  }));
  const sectionText = `
# 基础技能清单（通过技能查询工具读取，属于【基础技能】类型）
\`\`\`json
${buildSkillInventoryEntriesText(baseSkillEntries)}
\`\`\`

# 人员扩展技能清单（通过技能查询工具读取，属于【扩展技能】类型）
\`\`\`json
${buildSkillInventoryEntriesText(roleSkillEntries)}
\`\`\`
`.trim();
  return { dirText: trimmed ? resolveMemberSkillsDir(trimmed) : '', sectionText };
}
