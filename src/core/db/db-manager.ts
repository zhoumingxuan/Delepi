
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { app } from 'electron';

import { BUILTIN_EXECUTOR_TASK_TAGS } from '../constants';

import SCHEMA_SQL from './schema.sql?raw';

import EXISTING_DATABASE_SQL from './schema-upgrade.sql?raw';

const DB_FILE_NAME = 'delepi.db';

const DATA_DIR_NAME = 'data';

type TeamMemberRoleType = 1 | 2 | 3 | 4 | 5;

/** 解析数据库路径 */
function resolveDbPath(): string {
  const isDev = !app.isPackaged;
  return isDev
    ? path.join(process.cwd(), DATA_DIR_NAME, DB_FILE_NAME)
    : path.join(app.getPath('userData'), DB_FILE_NAME);
}

/** 按 @section 分段标记把存量库升级 SQL 文本切成段名到段正文的映射 */
function splitExistingDatabaseSql(sqlText: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const parts = sqlText.split(/^--\s*@section\s+([A-Za-z0-9_]+)[ \t]*\n/gm);
  for (let index = 1; index < parts.length; index += 2) {
    sections[parts[index]] = parts[index + 1];
  }
  return sections;
}

const EXISTING_DATABASE_SECTIONS = splitExistingDatabaseSql(EXISTING_DATABASE_SQL);

const CONVERSATION_TAGS_DDL = EXISTING_DATABASE_SECTIONS['conversation_tags'];

const CONVERSATION_MODEL_PROFILE_COLUMN_DDL =
  EXISTING_DATABASE_SECTIONS['conversations_model_profile_id'];

const TEAM_MEMBERS_DDL = EXISTING_DATABASE_SECTIONS['team_members'];

const TEAM_MEMBER_SKILLS_DDL = EXISTING_DATABASE_SECTIONS['team_member_skills'];

const AGENT_CONFIG_SLN_DDL = EXISTING_DATABASE_SECTIONS['agent_config_sln'];

interface TeamMemberSeed {
  nickname: string;
  roleType: TeamMemberRoleType;
  duty: string;
  skillTags: ReadonlyArray<(typeof BUILTIN_EXECUTOR_TASK_TAGS)[number]>;
}

const TEAM_MEMBER_SEEDS: ReadonlyArray<TeamMemberSeed> = [
  {
    nickname: '虎鲸小汐',
    roleType: 1,
    duty: '负责执行需要实际落地的操作。',
    skillTags: ['执行变更', '调查研究'],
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
    duty: '负责执行任何类型的实验，包括自动化的实验；负责执行任何类型的实验验证；负责对推论进行实验证明。',
    skillTags: ['问题诊断', '自动化交互', '调查研究'],
  },
  {
    nickname: '章鱼小墨',
    roleType: 5,
    duty: '负责任何类型的创意设计；负责任何类型的产品设计；负责评审视觉效果并给出修改建议；负责含视觉方案或者含用户交互方案的构建。',
    skillTags: ['调查研究', '方案设计', '视觉设计', '文书编写'],
  },
];

/** team_members 表为空时在同一事务内写入默认种子人员及其技能绑定 */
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
}

/** 每次初始化用单条 SQL 在门禁通过时把虎鲸小汐的技能绑定同步为 4 条固定标签（既有行就地改值，不足则补行） */
function syncOrcaWhaleSkillTagsOnce(db: Database.Database): void {
  db.exec(`
WITH
  target(seq, skill_tag) AS (
    VALUES (1, '执行变更'), (2, '调查研究'), (3, '用例编写'), (4, '文书编写')
  ),
  existing AS (
    SELECT rowid AS rid,
           created_at,
           ROW_NUMBER() OVER (ORDER BY created_at ASC, rowid ASC) AS seq
    FROM team_member_skills
    WHERE nickname = '虎鲸小汐'
  ),
  judged AS (
    SELECT rid,
           CASE
             WHEN typeof(created_at) <> 'text' THEN 0
             WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN
               CASE WHEN substr(created_at, 1, 4) >= '0100'
                     AND date(substr(created_at, 1, 10)) = substr(created_at, 1, 10)
                    THEN 1 ELSE 0 END
             WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]' THEN
               CASE WHEN substr(created_at, 1, 4) >= '0100'
                     AND date(substr(created_at, 1, 10)) = substr(created_at, 1, 10)
                     AND CAST(substr(created_at, 12, 2) AS INTEGER) <= 23
                     AND CAST(substr(created_at, 15, 2) AS INTEGER) <= 59
                     AND CAST(substr(created_at, 18, 2) AS INTEGER) <= 59
                    THEN 1 ELSE 0 END
             ELSE 0
           END AS ok,
           substr(created_at, 1, 10) AS date_part
    FROM existing
  ),
  gate AS (
    SELECT 1 AS ok
    WHERE (SELECT COUNT(*) FROM team_members WHERE nickname = '虎鲸小汐') = 1
      AND (SELECT COUNT(*) FROM existing) BETWEEN 1 AND 4
      AND NOT EXISTS (SELECT 1 FROM judged WHERE ok = 0 OR date_part >= '2026-12-02')
  ),
  plan AS (
    SELECT existing.rid AS rid,
           '虎鲸小汐' AS nickname,
           target.skill_tag AS skill_tag,
           existing.created_at AS created_at
    FROM existing
    JOIN target ON target.seq = existing.seq
    UNION ALL
    SELECT NULL, '虎鲸小汐', target.skill_tag, datetime('now','localtime')
    FROM target
    WHERE target.seq > (SELECT COUNT(*) FROM existing)
  )
INSERT INTO team_member_skills (rowid, nickname, skill_tag, created_at)
SELECT plan.rid, plan.nickname, plan.skill_tag, plan.created_at
FROM plan, gate
WHERE true
ON CONFLICT(rowid) DO UPDATE SET skill_tag = excluded.skill_tag
`);
}

/** 检查指定表是否存在指定列 */
function columnExists(db: Database.Database, tableName: string, columnName: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  return rows.some((row) => row.name === columnName);
}

/** 检查指定表是否存在 */
function tableExists(db: Database.Database, tableName: string): boolean {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).get(tableName);
  return row !== undefined;
}

export class DbManager {
  private dbInstance: Database.Database | null = null;

  /** 创建数据库管理器实例。 */
  constructor() {}

  /** 连接未建立时按需全量建库或就地补建缺失表，随后同步技能绑定并在人员表为空时注入默认人员 */
  public initialize(): void {
    if (this.dbInstance) {
      return;
    }

    const dbPath = resolveDbPath();

    const dataDir = path.dirname(dbPath);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    const dbExists = fs.existsSync(dbPath);

    const db = new Database(dbPath);
    this.dbInstance = db;

    const needsInit = !dbExists || !tableExists(db, 'conversations');

    if (needsInit) {
      db.exec(SCHEMA_SQL);

      if (!dbExists) {
      } else {
      }
    } else {

      if (!tableExists(db, 'conversation_tags')) {
        db.exec(CONVERSATION_TAGS_DDL);
      }

      if (!columnExists(db, 'conversations', 'model_profile_id')) {
        db.exec(CONVERSATION_MODEL_PROFILE_COLUMN_DDL);
      }

      if (!tableExists(db, 'team_members')) {
        db.exec(TEAM_MEMBERS_DDL);
      }
      if (!tableExists(db, 'team_member_skills')) {
        db.exec(TEAM_MEMBER_SKILLS_DDL);
      }
      if (!tableExists(db, 'agent_config_sln')) {
        db.exec(AGENT_CONFIG_SLN_DDL);
      }
    }

    syncOrcaWhaleSkillTagsOnce(db);

    seedDefaultTeamMembersIfEmpty(db);
  }

  /**
   * 释放数据库连接及其直接相关资源（职责对齐 main 侧 closeDb 的「关闭连接并释放句柄」）
   */
  public release(): void {
    const db = this.dbInstance;
    if (!db) {
      return;
    }
    try {
      db.close();
    } finally {
      this.dbInstance = null;
    }
  }
}
