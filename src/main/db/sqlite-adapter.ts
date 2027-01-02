/**
 * SQLite 数据库适配器
 * 数据表：team_roles / delivery_types / role_tools / projects / conversations / messages / context_compressions / settings / model_profiles / team_members / team_member_skills / memories / memory_relations
 * conversations.project_id 关联项目，model_profile_id 关联模型方案。
 * 存量库就地 ALTER TABLE ADD COLUMN 补建 + 存量行回填空串；不 DROP、不重建、不动既有列。
 * 值守模式的指令邮件一律不落库（不创建值守状态/已处理两张表；存量库中的
 * 两张旧表保留不动——仅代码不再创建、不再读写，且不执行任何 DROP/ALTER）
 * WAL 模式开启，无全文索引
 * Schema DDL 已内联，避免打包后路径解析问题
 */

import Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { app as electronApp } from 'electron';
import { nowIso } from './helpers';
import { migrateModelProfiles } from './model-profiles';
import { defaultDeliveries, defaultRolePrompt } from '../modules/executor-agent/role-defaults';
import { compareUpdateVersion } from '../modules/update/update-version';
import fs from 'fs';
import path from 'path';
import { app } from '../modules/task-server/desktop';
import {
  DB_FILE_NAME,
  DATA_DIR_NAME,
  BUILTIN_EXECUTOR_TASK_TAGS,
  TEAM_MEMBER_ROLE_TYPE_LABELS,
  type TeamMemberRoleType,
} from '../constants';

/** 解析数据库路径 */
function resolveDbPath(): string {
  const isDev = !app.isPackaged;
  return isDev
    ? path.join(process.cwd(), DATA_DIR_NAME, DB_FILE_NAME)
    : path.join(app.getPath('userData'), DB_FILE_NAME);
}

const SCHEMA_SQL = `-- ============================================================================
-- SQLite 数据库 Schema
-- 自动生成，请勿手动编辑
-- ============================================================================

-- PRAGMA 配置（仅在新数据库创建时执行）
PRAGMA foreign_keys = OFF;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

-- ============================================================================
-- 1. 项目与对话
-- ============================================================================
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL DEFAULT '',
    is_local INTEGER NOT NULL CHECK (is_local IN (0, 1)), -- 1 本机，0 远端
    ssh_json TEXT CHECK (ssh_json IS NULL OR json_valid(ssh_json)),
    aes_key BLOB NOT NULL CHECK (typeof(aes_key) = 'blob' AND length(aes_key) = 32),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '新对话',
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    is_running INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    -- 阶段7：会话级模型方案绑定（''=无方案：未选择或方案已被删除，运行期不回落任何其他方案）
    model_profile_id TEXT NOT NULL DEFAULT ''
);

-- ============================================================================
-- 2. 消息表（无全文索引）
-- ============================================================================
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    created_at TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
    UNIQUE (conversation_id, seq)
);

-- ============================================================================
-- 3. 上下文压缩表
-- ============================================================================
CREATE TABLE IF NOT EXISTS context_compressions (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    max_message_seq INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed')),
    context_text TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    finished_at TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
    UNIQUE (conversation_id, max_message_seq)
);

-- ============================================================================
-- 4. 设置表（键值对存储用户可配配置项）
-- ============================================================================
-- ============================================================================
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_profiles (
    id TEXT PRIMARY KEY NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    value_json TEXT NOT NULL CHECK (json_valid(value_json) AND json_type(value_json) = 'object' AND json_extract(value_json, '$.id') IS id)
);

-- ============================================================================
-- 6. 团队成员表（团队协作：成员基础画像；无主键、无索引、无约束，仅时间列带本地时区默认值）
-- role_type int 枚举：1=执行者、2=审核者、3=研究者、4=实验员、5=设计师（仅注释说明，不落 CHECK 约束）
-- ============================================================================
CREATE TABLE IF NOT EXISTS team_members (
    nickname TEXT,
    role_type INTEGER,
    profession TEXT,
    duty TEXT,
    is_multi_task_parallel INTEGER NOT NULL DEFAULT 1,
    status INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ============================================================================
-- 7. 团队成员技能表（团队协作：成员技能标签；无主键、无索引、无约束，仅时间列带本地时区默认值）
-- ============================================================================
CREATE TABLE IF NOT EXISTS team_member_skills (
    nickname TEXT,
    skill_tag TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ============================================================================
-- 8. 记忆表（编排者记忆系统）
-- id 为记忆ID：由 settings 表游标批量预分配的整数（INTEGER PRIMARY KEY，单调递增，删除后不复用）
-- applicable_scenes 为「适用场景」：记录时必填的非空文本（长度上限由仓储层校验）
-- created_at / last_queried_at 为本地时区定宽字符串 "YYYY-MM-DD HH:mm:ss"（字典序即时间序）
-- last_queried_at 允许为空：活跃记忆排序以 COALESCE(last_queried_at, created_at) 兜底
-- 关联记忆不在本表存储：见 memory_relations（来源记忆ID + 被关联记忆ID）
-- ============================================================================
CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY,
    project_id TEXT,
    conversation_id TEXT,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    applicable_scenes TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_queried_at TEXT
);

-- ============================================================================
-- 9. 记忆关联表（记忆间关联关系；按 memory_id 一次取回其全部关联记忆）
-- 不设外键：删除记忆时由仓储在同一事务内清理该记忆作为来源与目标的全部关联记录
-- ============================================================================
CREATE TABLE IF NOT EXISTS memory_relations (
    memory_id INTEGER NOT NULL,
    related_memory_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (memory_id, related_memory_id)
);

-- ============================================================================
-- 索引
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_conversations_project_id ON conversations(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations(updated_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conversation_seq ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_context_compressions_conversation_max_seq ON context_compressions(conversation_id, max_message_seq DESC);
CREATE INDEX IF NOT EXISTS idx_context_compressions_conversation_status ON context_compressions(conversation_id, status);
CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(COALESCE(last_queried_at, created_at) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);
CREATE INDEX IF NOT EXISTS idx_memory_relations_related ON memory_relations(related_memory_id);
`;

// 存量数据库升级，保持与内联建库脚本中的项目表和索引一致。
const PROJECTS_DDL = `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL DEFAULT '',
    is_local INTEGER NOT NULL CHECK (is_local IN (0, 1)), -- 1 本机，0 远端
    ssh_json TEXT CHECK (ssh_json IS NULL OR json_valid(ssh_json)),
    aes_key BLOB NOT NULL CHECK (typeof(aes_key) = 'blob' AND length(aes_key) = 32),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);`;
const PROJECT_INDEX_DDL = 'CREATE INDEX IF NOT EXISTS idx_conversations_project_id ON conversations(project_id) WHERE project_id IS NOT NULL;';

/**
 * conversations.model_profile_id 就地补建 DDL
 * 背景：getDb 的 needsInit 仅检查 conversations 表，存量库不会执行全量 SCHEMA_SQL，
 *       新增列必须在此单独补建；ADD COLUMN 带 NOT NULL DEFAULT '' 会把存量行回填为空串
 *       （=未绑定，行为等价于「历史会话从未绑定过方案」）。
 * 回滚：ALTER TABLE conversations DROP COLUMN model_profile_id;（SQLite ≥ 3.35）
 */
const CONVERSATION_MODEL_PROFILE_COLUMN_DDL =
  `ALTER TABLE conversations ADD COLUMN model_profile_id TEXT NOT NULL DEFAULT '';`;

/**
 * team_members 建表 DDL（存量库就地补建用，CREATE TABLE 语句与 SCHEMA_SQL 内定义逐字一致）
 * 背景：getDb 的 needsInit 仅检查 conversations 表，存量库会跳过全量 SCHEMA_SQL，
 *       新表必须在此单独补建（tableExists 判定 + IF NOT EXISTS，幂等，重复执行安全）
 */
const TEAM_MEMBERS_DDL = `-- team_members（团队成员，无主键/无索引/无约束；role_type int 枚举 1=执行者、2=审核者、3=研究者、4=实验员、5=设计师）
CREATE TABLE IF NOT EXISTS team_members (
    nickname TEXT,
    role_type INTEGER,
    profession TEXT,
    duty TEXT,
    is_multi_task_parallel INTEGER NOT NULL DEFAULT 1,
    status INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);
`;

/**
 * team_member_skills 建表 DDL（存量库就地补建用，CREATE TABLE 语句与 SCHEMA_SQL 内定义逐字一致）
 * 背景同上：存量库不会执行全量 SCHEMA_SQL，新表在此单独补建（幂等）
 */
const TEAM_MEMBER_SKILLS_DDL = `-- team_member_skills（团队成员技能标签：nickname/skill_tag，无主键/无索引/无约束）
CREATE TABLE IF NOT EXISTS team_member_skills (
    nickname TEXT,
    skill_tag TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);
`;

/**
 * memories / memory_relations 建表 DDL（存量库就地补建用，CREATE TABLE / CREATE INDEX 与 SCHEMA_SQL 内定义逐字一致）
 * 背景：getDb 的 needsInit 仅检查 conversations 表，存量库会跳过全量 SCHEMA_SQL，
 *       新表必须在此单独补建（IF NOT EXISTS，幂等，重复执行安全）
 */
const MEMORIES_DDL = `CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY,
    project_id TEXT,
    conversation_id TEXT,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    applicable_scenes TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_queried_at TEXT
);
CREATE TABLE IF NOT EXISTS memory_relations (
    memory_id INTEGER NOT NULL,
    related_memory_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (memory_id, related_memory_id)
);
CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(COALESCE(last_queried_at, created_at) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);
CREATE INDEX IF NOT EXISTS idx_memory_relations_related ON memory_relations(related_memory_id);
`;

/** memories.type 迁移用的临时列名（只在迁移事务内存在，事务末尾改回 type，对上层仓储完全透明） */
const MEMORIES_TYPE_COLUMN_TEMP = 'type_new';

/**
 * 判定 memories.type 是否仍是「带枚举 CHECK 的旧列形态」——只看 PRAGMA table_info 的结构事实，
 * 不读 sqlite_master：旧建表语句把 type 写成 `type TEXT NOT NULL CHECK (type IN (...))`，该列无默认值；
 * 三步法新增的列是 `type_new TEXT NOT NULL DEFAULT ''`，改名回 type 后默认值留存，
 * 故「type 列存在且默认值不是空串」即判定为待迁移；迁移完成后再启动即零操作。
 */
function memoriesTypeColumnNeedsRebuild(db: Database.Database): boolean {
  const columns = db.prepare('PRAGMA table_info(memories)').all() as Array<{
    name?: string;
    dflt_value?: string | null;
  }>;
  const typeColumn = columns.find((column) => column.name === 'type');
  return typeColumn !== undefined && typeColumn.dflt_value !== "''";
}

/**
 * 存量 memories.type 枚举 CHECK 约束迁移（三步法：新增字段 → 搬数据 → 删旧字段）：
 * ① ALTER TABLE memories ADD COLUMN type_new TEXT NOT NULL DEFAULT ''（新增字段，不带 CHECK）
 * ② UPDATE memories SET type_new = COALESCE(type, '')（把旧字段数据复制到新字段）
 * ③ ALTER TABLE memories DROP COLUMN type（删除旧字段；DROP COLUMN 需 SQLite ≥ 3.35）
 * ④ ALTER TABLE memories RENAME COLUMN type_new TO type（新字段改回原列名，上层 SQL 无需改动）
 * 列级 CHECK 属于 type 列定义的一部分，第③步随列一起消失；若约束写成表级 CHECK（引用列名），
 * DROP COLUMN 会被 SQLite 拒绝（error in table memories after drop column: no such column: type），
 * 此时整段事务回滚、原表一字未改，仅记录告警并保留旧约束，不留半成品状态。
 * 全程不建新表、不复制全表、不删表、不改写 schema 文本。
 */
function migrateMemoriesTypeColumnEnumCheck(db: Database.Database): void {
  if (!memoriesTypeColumnNeedsRebuild(db)) {
    return;
  }
  const migrate = db.transaction((): void => {
    if (!columnExists(db, 'memories', MEMORIES_TYPE_COLUMN_TEMP)) {
      db.exec(`ALTER TABLE memories ADD COLUMN ${MEMORIES_TYPE_COLUMN_TEMP} TEXT NOT NULL DEFAULT '';`);
    }
    db.exec(`UPDATE memories SET ${MEMORIES_TYPE_COLUMN_TEMP} = COALESCE(type, '');`);
    db.exec(`ALTER TABLE memories DROP COLUMN type;`);
    db.exec(`ALTER TABLE memories RENAME COLUMN ${MEMORIES_TYPE_COLUMN_TEMP} TO type;`);
    const integrity = db.pragma('integrity_check', { simple: true }) as string;
    if (integrity !== 'ok') {
      throw new Error(`memories.type 列重建后 integrity_check 未通过：${integrity}`);
    }
  });
  try {
    migrate();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[SQLite] memories.type column rebuild skipped (old CHECK kept, table unchanged): ${reason}`);
    return;
  }
  console.log('[SQLite] memories.type enum CHECK removed (column rebuilt in place: add → copy → drop → rename)');
}

/**
 * memories 缺列补建清单（存量库就地补列用）
 * 背景：getDb 的 needsInit 仅检查 conversations 表，存量库不会执行全量 SCHEMA_SQL；
 *       更旧版本创建的 memories 表缺少后续新增列，列表/检索 SQL 会报 no such column。
 * 逐列 PRAGMA table_info 检测，缺哪列补哪列；ADD COLUMN 带 NOT NULL DEFAULT（可空列除外），
 * 存量行由默认值回填；id 为主键列，ADD COLUMN 不能补主键，不纳入清单。
 * 不删列、不改既有列、不重建表、不动索引。
 */
const MEMORIES_COLUMN_MIGRATIONS: ReadonlyArray<{ column: string; ddl: string }> = [
  { column: 'type', ddl: `ALTER TABLE memories ADD COLUMN type TEXT NOT NULL DEFAULT '知识';` },
  { column: 'title', ddl: `ALTER TABLE memories ADD COLUMN title TEXT NOT NULL DEFAULT '';` },
  { column: 'content', ddl: `ALTER TABLE memories ADD COLUMN content TEXT NOT NULL DEFAULT '';` },
  { column: 'applicable_scenes', ddl: `ALTER TABLE memories ADD COLUMN applicable_scenes TEXT NOT NULL DEFAULT '';` },
  { column: 'created_at', ddl: `ALTER TABLE memories ADD COLUMN created_at TEXT NOT NULL DEFAULT '';` },
  { column: 'last_queried_at', ddl: `ALTER TABLE memories ADD COLUMN last_queried_at TEXT;` },
];

/**
 * 默认种子人员（team_members 全空时注入）
 * - nickname：由实现方拟定，统一为二次元风格且不含事务职责类字样，5 个昵称互不相同，长度 ≤ 32
 * - roleType：与 TEAM_MEMBER_ROLE_TYPE_LABELS 键集同源（1=执行者、2=审核者、3=研究者、4=实验员、5=设计师）
 * - profession：留空（写 NULL，不编造职业内容）
 * - duty：需求给定的职责原文，逐字写入（「技能：…」子句不并入职责，技能落 team_member_skills）
 * - skillTags：类型锁定为内置基础技能标签字面量联合 (typeof BUILTIN_EXECUTOR_TASK_TAGS)[number]，
 *   非内置标签取值会直接编译失败（杜绝新增或改名技能标签）
 */
interface TeamMemberSeed {
  nickname: string;
  roleType: TeamMemberRoleType;
  duty: string;
  skillTags: ReadonlyArray<(typeof BUILTIN_EXECUTOR_TASK_TAGS)[number]>;
}

/** 5 条默认种子人员：执行者 5 / 审核者 2 / 研究者 4 / 实验员 3 / 设计师 4，技能绑定合计 18 条 */
const TEAM_MEMBER_SEEDS: ReadonlyArray<TeamMemberSeed> = [
  {
    nickname: '虎鲸小汐',
    roleType: 1,
    duty: '负责执行需要实际落地的操作。',
    skillTags: ['执行变更', '调查研究', '用例编写', '文书编写'],
  },
  {
    nickname: '水母小澪',
    roleType: 2,
    duty: '负责对已完成的成果进行深度验证和核查。',
    skillTags: ['用例执行', '用例编写'],
  },
  {
    nickname: '海豚千夏',
    roleType: 3,
    duty: '负责研究目标并给出结论；负责分析出现问题的根因；负责研究任何类型的可行方案。',
    skillTags: ['问题诊断', '调查研究', '方案设计', '文书编写'],
  },
  {
    nickname: '鲸鲨潮音',
    roleType: 4,
    duty: '负责开展实验、验证推论及执行自动化交互，提供实测结果与依据。',
    skillTags: ['问题诊断', '自动化交互', '调查研究'],
  },
  {
    nickname: '章鱼小墨',
    roleType: 5,
    duty: '负责任何类型的创意设计；负责任何类型的产品设计；负责评审视觉效果并给出修改建议；负责含视觉方案或者含用户交互方案的构建。',
    skillTags: ['调查研究', '方案设计', '视觉设计', '文书编写'],
  },
];

/**
 * 人员数据全为空时注入默认种子人员（人员行与技能绑定行在同一事务内原子写入）
 * 判定口径严格按「人员数据全为空则默认加一些数据」：team_members 行数为 0 即注入；
 * 已有任意 1 条及以上人员则整段跳过（不新增任何人员行或技能行，不引入标记表/标记字段/开关）。
 * 覆盖两条基线：数据库文件首次创建（SCHEMA_SQL 建表后表为空）与存量库表为空（含就地补建表后为空）。
 */
function seedDefaultTeamMembersIfEmpty(db: Database.Database): void {
  const existing = db.prepare('SELECT COUNT(*) AS total FROM team_members').get() as
    | { total: number }
    | undefined;
  if (existing && existing.total > 0) {
    return;
  }

  const insertMember = db.prepare(`
    INSERT INTO team_members (nickname, role_type, profession, duty, is_multi_task_parallel, status, created_at, updated_at)
    VALUES (?, ?, NULL, ?, 1, 1, datetime('now','localtime'), datetime('now','localtime'))
  `);
  const insertSkill = db.prepare(`
    INSERT INTO team_member_skills (nickname, skill_tag, created_at)
    VALUES (?, ?, datetime('now','localtime'))
  `);

  const seed = db.transaction(() => {
    let memberCount = 0;
    let skillCount = 0;
    for (const member of TEAM_MEMBER_SEEDS) {
      insertMember.run(member.nickname, member.roleType, member.duty);
      memberCount += 1;
      for (const tag of member.skillTags) {
        insertSkill.run(member.nickname, tag);
        skillCount += 1;
      }
    }
    return { memberCount, skillCount };
  });

  const { memberCount, skillCount } = seed();
  console.log(
    `[SQLite] Default team members seeded (team_members was empty): members=${memberCount}, skills=${skillCount} at ${resolveDbPath()}`
  );
}

/** 存量技能绑定同步（每次启动幂等执行；按 team_member_skills.created_at 判期且在代码层比较，只就地改值既有行） */
const TEAM_MEMBER_SKILLS_SYNC_ORCA_NICKNAME = '虎鲸小汐';
const TEAM_MEMBER_SKILLS_SYNC_ORCA_CUTOFF_DATE_KEY = 20261202;
const TEAM_MEMBER_SKILLS_SYNC_ORCA_SKILL_TAGS: ReadonlyArray<(typeof BUILTIN_EXECUTOR_TASK_TAGS)[number]> = [
  '执行变更',
  '调查研究',
  '用例编写',
  '文书编写',
];

const TEAM_MEMBER_SKILLS_SYNC_ORCA_UPDATE_SQL = `UPDATE team_member_skills SET skill_tag = ? WHERE rowid = ?`;

const TEAM_MEMBER_SKILLS_SYNC_ORCA_INSERT_SQL = `INSERT INTO team_member_skills (nickname, skill_tag, created_at) VALUES (?, ?, datetime('now','localtime'))`;

/** 仅接受 YYYY-MM-DD 与 YYYY-MM-DD HH:MM:SS；返回 yyyymmdd 数值键，格式或取值非法返回 null */
function parseCreatedAtDateKey(createdAt: string | null): number | null {
  if (typeof createdAt !== 'string') {
    return null;
  }
  const parts = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/.exec(createdAt);
  if (parts === null) {
    return null;
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const normalized = new Date(Date.UTC(year, month - 1, day));
  if (
    normalized.getUTCFullYear() !== year ||
    normalized.getUTCMonth() !== month - 1 ||
    normalized.getUTCDate() !== day
  ) {
    return null;
  }
  if (parts[4] !== undefined) {
    const hour = Number(parts[4]);
    const minute = Number(parts[5]);
    const second = Number(parts[6]);
    if (hour > 23 || minute > 59 || second > 59) {
      return null;
    }
  }
  return year * 10000 + month * 100 + day;
}

/** 技能绑定行自身的 created_at 是否早于 2026-12-02 00:00:00；解析失败与不早于界值均显式判为不满足并记日志 */
function isOrcaWhaleSkillBindingBeforeCutoff(row: {
  row_id: number;
  created_at: string | null;
}): boolean {
  const dateKey = parseCreatedAtDateKey(row.created_at);
  if (dateKey === null) {
    console.log(
      `[SQLite] 虎鲸小汐 技能绑定行 rowid=${row.row_id} 的 team_member_skills.created_at 无法解析为 YYYY-MM-DD / YYYY-MM-DD HH:MM:SS（实际值：${String(row.created_at)}），判为不满足 2026-12-02 之前，本次不改写任何技能绑定`
    );
    return false;
  }
  if (dateKey >= TEAM_MEMBER_SKILLS_SYNC_ORCA_CUTOFF_DATE_KEY) {
    console.log(
      `[SQLite] 虎鲸小汐 技能绑定行 rowid=${row.row_id} 的 team_member_skills.created_at=${String(row.created_at)} 不早于 2026-12-02 00:00:00，本次不改写任何技能绑定`
    );
    return false;
  }
  return true;
}

function syncOrcaWhaleSkillTagsOnce(db: Database.Database): void {
  const updateSkillTag = db.prepare(TEAM_MEMBER_SKILLS_SYNC_ORCA_UPDATE_SQL);
  const insertSkillTag = db.prepare(TEAM_MEMBER_SKILLS_SYNC_ORCA_INSERT_SQL);
  const targetTags = TEAM_MEMBER_SKILLS_SYNC_ORCA_SKILL_TAGS;

  const apply = db.transaction((): void => {
    const members = db
      .prepare('SELECT rowid AS row_id, nickname FROM team_members WHERE nickname = ?')
      .all(TEAM_MEMBER_SKILLS_SYNC_ORCA_NICKNAME) as Array<{
      row_id: number;
      nickname: string | null;
    }>;
    if (members.length > 1) {
      const listed = members.map((member) => `rowid=${member.row_id}`).join('；');
      console.log(
        `[SQLite] 虎鲸小汐 在 team_members 命中 ${members.length} 行（${listed}），判为无法精确定位角色行，已中止同步`
      );
      return;
    }
    if (members.length === 0) {
      console.log('[SQLite] 虎鲸小汐 角色行尚不存在（首次建库路径），技能绑定同步无事可做');
      return;
    }
    const existing = db
      .prepare(
        'SELECT rowid AS row_id, skill_tag, created_at FROM team_member_skills WHERE nickname = ? ORDER BY created_at ASC, rowid ASC'
      )
      .all(TEAM_MEMBER_SKILLS_SYNC_ORCA_NICKNAME) as Array<{
      row_id: number;
      skill_tag: string | null;
      created_at: string | null;
    }>;
    if (existing.length === 0) {
      console.log(
        '[SQLite] 虎鲸小汐 无既有技能绑定行，缺少可判期的 team_member_skills.created_at，本次不做任何写入'
      );
      return;
    }
    if (existing.length > targetTags.length) {
      const listedRowIds = existing.map((row) => row.row_id).join(', ');
      console.log(
        `[SQLite] 虎鲸小汐 既有技能绑定行数 ${existing.length} 多于目标 ${targetTags.length} 项，按规则不删除任何行、不改写多余行，本次跳过（现有 rowid：${listedRowIds}）`
      );
      return;
    }
    const notBeforeCutoff = existing.filter((row) => !isOrcaWhaleSkillBindingBeforeCutoff(row));
    if (notBeforeCutoff.length > 0) {
      console.log(
        `[SQLite] 虎鲸小汐 有 ${notBeforeCutoff.length} 行技能绑定行的 team_member_skills.created_at 无法判为 2026-12-02 之前（rowid：${notBeforeCutoff.map((row) => row.row_id).join(', ')}），本次不改写任何技能绑定`
      );
      return;
    }
    for (let index = 0; index < existing.length; index += 1) {
      const row = existing[index];
      const updated = updateSkillTag.run(targetTags[index], row.row_id);
      if (updated.changes !== 1) {
        throw new Error(
          `虎鲸小汐 技能绑定行 rowid=${row.row_id} 就地改值影响行数 ${updated.changes}（应为 1），本次同步整体回滚`
        );
      }
    }
    let insertedCount = 0;
    for (let index = existing.length; index < targetTags.length; index += 1) {
      insertSkillTag.run(TEAM_MEMBER_SKILLS_SYNC_ORCA_NICKNAME, targetTags[index]);
      insertedCount += 1;
    }
    console.log(
      `[SQLite] 虎鲸小汐 技能绑定同步完成：就地改值 ${existing.length} 行（rowid：${existing.map((row) => row.row_id).join(', ')}），补行 ${insertedCount} 条`
    );
  });

  apply();
}

/** 数据库连接单例 */
let dbInstance: Database.Database | null = null;

/**
 * 检查指定列是否存在（conversations.model_profile_id 就地补建判定）
 */
function columnExists(db: Database.Database, tableName: string, columnName: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  return rows.some((row) => row.name === columnName);
}

function availableBuiltinName(name: string, lookup: Database.Statement): string {
  let candidate = name;
  for (let n = 1; lookup.get(candidate); n++) {
    candidate = n === 1 ? name + '（内置）' : name + '（内置 ' + n + '）';
  }
  return candidate;
}

function readAppVersion(db: Database.Database): string | undefined {
  return db.prepare("SELECT json_extract(value_json, '$') FROM settings WHERE key = 'appVersion'")
    .pluck().get() as string | undefined;
}

function saveAppVersion(db: Database.Database, version: string): void {
  db.prepare(`
    INSERT INTO settings (key, value_json, updated_at) VALUES ('appVersion', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(JSON.stringify(version), nowIso());
}

const DEFAULT_ADVISOR = {
  role: '专业顾问',
  nickname: '海獭知微',
  duty: '负责提供专业解答与咨询建议，限于依据已有材料或核实个别事实即可直接答复的单一问题。',
};

// 兼容 availableBuiltinName 在旧库中为重名的内置项添加的后缀。
function builtinBaseName(name: string): string {
  return name.replace(/（内置(?: \d+)?）$/, '');
}

// 仅升级时覆盖本次调整的默认人员职责，保留同角色的其他人员。
function syncDefaultMemberDuties(db: Database.Database): void {
  const experimenter = TEAM_MEMBER_SEEDS.find(member => member.roleType === 4);
  const members = db.prepare(`
    SELECT m.rowid AS id, m.nickname, m.role_type, r.name AS role
    FROM team_members m JOIN team_roles r ON r.id = m.role_type
    WHERE r.builtin = 1 AND (m.nickname = ? OR m.nickname LIKE ?)
    ORDER BY m.rowid
  `).all(experimenter?.nickname ?? null, DEFAULT_ADVISOR.nickname + '%') as {
    id: number; nickname: string; role_type: number; role: string;
  }[];
  const update = db.prepare(`
    UPDATE team_members SET duty = @duty, updated_at = datetime('now','localtime')
    WHERE rowid = @id AND duty IS NOT @duty
  `);
  if (experimenter) {
    const member = members.find(m => m.role_type === experimenter.roleType && m.nickname === experimenter.nickname);
    if (member) update.run({ id: member.id, duty: experimenter.duty });
  }

  // 顾问与其内置角色同时创建，后续新增的同岗人员即使使用内置后缀也不重复更新。
  const advisor = members.find(m => builtinBaseName(m.role) === DEFAULT_ADVISOR.role
    && builtinBaseName(m.nickname) === DEFAULT_ADVISOR.nickname);
  if (advisor) update.run({ id: advisor.id, duty: DEFAULT_ADVISOR.duty });
}

function syncRolePrompts(db: Database.Database, currentVersion: string): void {
  db.transaction(() => {
    const previousVersion = readAppVersion(db);
    const sameVersion = previousVersion === currentVersion;
    if (!sameVersion) {
      saveAppVersion(db, currentVersion);
      if (previousVersion && compareUpdateVersion(previousVersion, currentVersion) >= 0) return;
      if (previousVersion) syncDefaultMemberDuties(db);
    }

    // 同版本只核对内置角色，首次初始化和升级仍按原逻辑重置全部角色。
    const roles = db.prepare(`
      SELECT id, name, builtin, default_prompt_json FROM team_roles
      WHERE builtin = 1 OR ? = 0
    `).all(Number(sameVersion)) as {
      id: number; name: string; builtin: number; default_prompt_json: string;
    }[];
    const reset = db.prepare(`
      UPDATE team_roles SET default_prompt_json = @prompt, custom_prompt_json = '{}'
      WHERE id = @id AND (default_prompt_json <> @prompt OR custom_prompt_json <> '{}')
    `);
    for (const role of roles) {
      // 同名时 availableBuiltinName 会为内置角色添加后缀，自建角色始终沿用执行者模板。
      const name = role.builtin ? builtinBaseName(role.name) : '执行者';
      const defaults = defaultRolePrompt(name);
      // 比较默认章节的实际内容，忽略 JSON 排版和键顺序。
      if (sameVersion && isDeepStrictEqual(JSON.parse(role.default_prompt_json), defaults)) continue;
      reset.run({ id: role.id, prompt: JSON.stringify(defaults) });
    }
  }).immediate();
}

/** 仅负责初次建表和旧库补列。 */
function migrateRolePrompts(db: Database.Database): void {
  db.transaction(() => {
    // 取得写锁后再判断，以另一连接刚提交的表结构为准。
    if (columnExists(db, 'team_roles', 'delivery_type_id')) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_types (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT NOT NULL,
        protocol TEXT NOT NULL CHECK (protocol IN ('report', 'direct')),
        default_prompt TEXT NOT NULL,
        custom_prompt TEXT,
        builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      ALTER TABLE team_roles ADD COLUMN delivery_type_id INTEGER REFERENCES delivery_types(id);
      ALTER TABLE team_roles ADD COLUMN default_prompt_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(default_prompt_json) AND json_type(default_prompt_json) = 'object');
      ALTER TABLE team_roles ADD COLUMN custom_prompt_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(custom_prompt_json) AND json_type(custom_prompt_json) = 'object');
    `);
    const addDelivery = db.prepare(`
      INSERT OR IGNORE INTO delivery_types (name, description, protocol, default_prompt, builtin)
      VALUES (@name, @description, @protocol, @prompt, 1)
    `);
    for (const delivery of defaultDeliveries) addDelivery.run(delivery);
    const deliveryId = db.prepare('SELECT id FROM delivery_types WHERE name = ?').pluck();
    const reportId = deliveryId.get('权威简报');
    const directId = deliveryId.get('直接答复');
    if (!reportId || !directId) throw Error('内置交付类型缺失');

    const configure = db.prepare('UPDATE team_roles SET delivery_type_id = ?, default_prompt_json = ? WHERE id = ?');
    const roles = db.prepare('SELECT id, name, builtin FROM team_roles').all() as { id: number; name: string; builtin: number }[];
    for (const role of roles) {
      const defaults = defaultRolePrompt(role.builtin ? role.name : '执行者');
      configure.run(reportId, JSON.stringify(defaults), role.id);
    }

    // 存量角色可能已占用第 6 号或同名。仅对新建内置项消歧，人员关联使用实际分配的 ID。
    const advisor = availableBuiltinName(DEFAULT_ADVISOR.role, db.prepare('SELECT 1 FROM team_roles WHERE name = ?'));
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO team_roles (name, builtin, delivery_type_id, default_prompt_json) VALUES (?, 1, ?, ?)
    `).run(advisor, directId, JSON.stringify(defaultRolePrompt(DEFAULT_ADVISOR.role)));
    const nickname = availableBuiltinName(DEFAULT_ADVISOR.nickname, db.prepare('SELECT 1 FROM team_members WHERE nickname = ?'));
    db.prepare(`
      INSERT INTO team_members (nickname, role_type, duty, is_multi_task_parallel, status)
      VALUES (?, ?, ?, 1, 1)
    `).run(nickname, lastInsertRowid, DEFAULT_ADVISOR.duty);
  }).immediate();
}

/**
 * memories 缺列就地补齐（PRAGMA table_info 逐列检测，缺哪列补哪列）
 * 幂等：列已存在即跳过，连续多次初始化不会重复加列；整段补列在单一事务内执行，
 * 任一补列失败则回滚，不留下半补齐状态。
 */
function ensureMemoriesColumns(db: Database.Database): void {
  const pending = MEMORIES_COLUMN_MIGRATIONS.filter(
    (migration) => !columnExists(db, 'memories', migration.column),
  );
  if (pending.length === 0) {
    return;
  }
  const upgrade = db.transaction(() => {
    for (const migration of pending) {
      db.exec(migration.ddl);
      console.log(`[SQLite] memories.${migration.column} column added (in-place upgrade)`);
    }
  });
  upgrade();
}

function resetLegacyMemories(db: Database.Database): void {
  if (!tableExists(db, 'memories')) return;
  if (columnExists(db, 'memories', 'project_id') && columnExists(db, 'memories', 'conversation_id')) return;
  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS memory_relations; DROP TABLE memories;');
    db.exec(MEMORIES_DDL);
  })();
}

/**
 * 检查指定表是否存在
 */
function tableExists(db: Database.Database, tableName: string): boolean {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).get(tableName);
  return row !== undefined;
}

/**
 * 获取数据库实例（懒初始化）
 * - 数据库文件不存在 → 创建数据库并执行内联 DDL
 * - 数据库文件存在但 conversations 表不存在 → 执行 DDL 补建
 * - 数据库文件存在且 conversations 表存在 → 跳过 DDL，直接返回
 */
export function getDb(): Database.Database {
  if (dbInstance) {
    return dbInstance;
  }

  const dbPath = resolveDbPath();

  // 结构初始化和迁移只在主进程启动时执行，任务服务只连接已就绪的库。
  if (process.type === 'utility') {
    dbInstance = new Database(dbPath, { fileMustExist: true });
    dbInstance.pragma('foreign_keys = ON');
    return dbInstance;
  }

  // 确保数据目录存在
  const dataDir = path.dirname(dbPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // 检测数据库文件是否已存在
  const dbExists = fs.existsSync(dbPath);

  dbInstance = new Database(dbPath);
  if (dbExists) resetLegacyMemories(dbInstance);

  // 检查核心表是否存在（处理数据库文件存在但表缺失的异常情况，
  // 例如打包产物中 schema.sql 缺失导致首次初始化失败留下空文件）
  const needsInit = !dbExists || !tableExists(dbInstance, 'conversations');

  if (needsInit) {
    // 使用内联的 schema SQL（避免打包后文件路径解析问题）
    dbInstance.exec(SCHEMA_SQL);

    if (!dbExists) {
      console.log(`[SQLite] Database created and initialized at: ${dbPath}`);
    } else {
      console.log(`[SQLite] Database file existed but tables missing, re-initialized at: ${dbPath}`);
    }
    console.log(`[SQLite] Tables: projects, conversations, messages, context_compressions, settings, model_profiles, team_members, team_member_skills, memories, memory_relations`);
  } else {
    console.log(`[SQLite] Database already exists, skipping DDL/PRAGMA: ${dbPath}`);

    dbInstance.exec(PROJECTS_DDL);
    if (!columnExists(dbInstance, 'projects', 'is_local')) {
      // 早期项目表只支持本机和 SSH。只在补列时区分一次，后续以 is_local 为准。
      const db = dbInstance;
      db.transaction(() => {
        db.exec('ALTER TABLE projects ADD COLUMN is_local INTEGER NOT NULL DEFAULT 1 CHECK (is_local IN (0, 1))');
        db.exec('UPDATE projects SET is_local = 0 WHERE ssh_json IS NOT NULL');
      })();
    }
    if (!columnExists(dbInstance, 'conversations', 'project_id')) {
      dbInstance.exec('ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL');
    }
    dbInstance.exec(PROJECT_INDEX_DDL);

    // conversations.model_profile_id 就地补建（ADD COLUMN + 存量行回填空串；
    // 不 DROP 表、不删改既有列、不重建表）
    if (!columnExists(dbInstance, 'conversations', 'model_profile_id')) {
      dbInstance.exec(CONVERSATION_MODEL_PROFILE_COLUMN_DDL);
      console.log('[SQLite] conversations.model_profile_id column added (in-place upgrade, 存量行回填空串)');
    }

    // 团队表就地补建（needsInit 仅检查 conversations 表，既有库不会执行全量 SCHEMA_SQL；
    // tableExists 判定 + IF NOT EXISTS 幂等：不删表、不改既有表结构、不重建表）
    if (!tableExists(dbInstance, 'team_members')) {
      dbInstance.exec(TEAM_MEMBERS_DDL);
      console.log('[SQLite] team_members table created (in-place upgrade)');
    }
    if (!tableExists(dbInstance, 'team_member_skills')) {
      dbInstance.exec(TEAM_MEMBER_SKILLS_DDL);
      console.log('[SQLite] team_member_skills table created (in-place upgrade)');
    }

    // 记忆表与记忆关联表就地补建（needsInit 仅检查 conversations 表，既有库不会执行全量 SCHEMA_SQL；
    // IF NOT EXISTS 幂等：只补建缺失的表与索引，不删表、不改既有表结构、不重建表）
    const hadMemoriesTable = tableExists(dbInstance, 'memories');
    const hadMemoryRelationsTable = tableExists(dbInstance, 'memory_relations');
    // 旧库可能缺少索引依赖的 last_queried_at，须先补列。
    if (hadMemoriesTable) ensureMemoriesColumns(dbInstance);
    dbInstance.exec(MEMORIES_DDL);
    if (!hadMemoriesTable) {
      console.log('[SQLite] memories table created (in-place upgrade)');
    }
    if (!hadMemoryRelationsTable) {
      console.log('[SQLite] memory_relations table created (in-place upgrade)');
    }
  }

  // 旧库兼容自由文本记忆类型。
  if (tableExists(dbInstance, 'memories')) {
    migrateMemoriesTypeColumnEnumCheck(dbInstance);
  }

  try {
    migrateModelProfiles(dbInstance);
  } catch (error) {
    // 保留可读的旧配置。原键存在时仓储层拒绝覆盖，避免丢失无法识别的方案。
    if (!dbInstance.prepare("SELECT 1 FROM settings WHERE key='modelProfiles'").get()) {
      closeDb();
      throw error;
    }
    console.error('[SQLite] 模型方案未迁移，原记录已保留，方案只读');
  }

  // 保留存量人员的 role_type 编号，内置角色只补缺失项。
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS team_roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      builtin INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS role_tools (
      role_id INTEGER NOT NULL REFERENCES team_roles(id),
      name TEXT NOT NULL,
      files TEXT NOT NULL,
      PRIMARY KEY (role_id, name)
    );
  `);
  const seedRole = dbInstance.prepare('INSERT OR IGNORE INTO team_roles (id, name, builtin) VALUES (?, ?, 1)');
  for (const [id, label] of Object.entries(TEAM_MEMBER_ROLE_TYPE_LABELS)) seedRole.run(Number(id), label);

  syncOrcaWhaleSkillTagsOnce(dbInstance);

  // 人员数据全为空（首次建库 / 存量库表为空）→ 注入默认种子人员（5 角色各 1 名 + 技能绑定）
  seedDefaultTeamMembersIfEmpty(dbInstance);
  try {
    migrateRolePrompts(dbInstance);
    syncRolePrompts(dbInstance, electronApp.getVersion());
  } catch (error) {
    closeDb();
    throw error;
  }

  return dbInstance;
}

/**
 * 关闭数据库连接
 */
export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
    console.log('[SQLite] Database connection closed.');
  }
}

/**
 * 获取数据库路径（用于调试）
 */
export function getDbPath(): string {
  return resolveDbPath();
}
