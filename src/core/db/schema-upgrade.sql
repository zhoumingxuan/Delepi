-- ============================================================================
-- 存量数据库升级 SQL：把「已有数据库」升级到最新结构（最新结构 = schema.sql 建出的全新库结构）
-- 执行时机：库文件已存在且 conversations 表存在（needsInit = false）时，按下列判断条件逐项补建表 / 补列；
--           库文件不存在或 conversations 表缺失时执行 schema.sql，本文件不参与。
-- 分段标记 `-- @section <名称>` 为分段注释行，不是 SQL 语句；
-- 每个分段的正文与改造前 db-manager.ts 内对应常量字面值逐字一致，
-- 分段仅用于保持改造前「逐判断条件、逐次 db.exec」的执行边界，未新增、未改写、未删除任何语句。
-- ============================================================================

-- @section conversation_tags
-- conversation_tags（方向3：对话列表自定义标签）
CREATE TABLE IF NOT EXISTS conversation_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    UNIQUE (conversation_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_conversation_tags_conversation ON conversation_tags(conversation_id);
-- @section conversations_model_profile_id
ALTER TABLE conversations ADD COLUMN model_profile_id TEXT NOT NULL DEFAULT '';
-- @section team_members
-- team_members（团队成员，无主键/无索引/无约束；role_type int 枚举 1=执行者、2=审核者、3=研究者、4=实验员、5=设计师）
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
-- @section team_member_skills
-- team_member_skills（团队成员技能标签：nickname/skill_tag，无主键/无索引/无约束）
CREATE TABLE IF NOT EXISTS team_member_skills (
    nickname TEXT,
    skill_tag TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);
-- @section agent_config_sln
-- agent_config_sln（配置方案：sln_type 1=本地配置、2=远端配置；仅建结构，不含任何数据行）
CREATE TABLE IF NOT EXISTS agent_config_sln (
    id TEXT PRIMARY KEY,
    sln_name TEXT NOT NULL,
    -- sln_type int 枚举：1=本地配置、2=远端配置
    sln_type INTEGER NOT NULL CHECK (sln_type IN (1, 2)),
    sln_json_data TEXT NOT NULL CHECK (json_valid(sln_json_data)),
    create_time TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    update_time TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
