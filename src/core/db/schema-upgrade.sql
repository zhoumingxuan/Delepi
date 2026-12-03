-- ============================================================================
-- 存量数据库升级 SQL：为已有数据库逐段补建缺失的表与列
-- 每段以 -- @section 标记行开头，标记行不是 SQL 语句
-- ============================================================================

-- @section conversation_tags
-- 对话标签表：对话列表的自定义标签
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
-- 团队成员表：role_type 1=执行者、2=审核者、3=研究者、4=实验员、5=设计师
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
-- 团队成员技能表：记录成员昵称与对应的技能标签
CREATE TABLE IF NOT EXISTS team_member_skills (
    nickname TEXT,
    skill_tag TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);
-- @section agent_config_sln
-- 配置方案表（AI 配置方案）
CREATE TABLE IF NOT EXISTS agent_config_sln (
    id TEXT PRIMARY KEY,
    sln_name TEXT NOT NULL,
    -- sln_type int 枚举：1=本地配置、2=远端配置
    sln_type INTEGER NOT NULL CHECK (sln_type IN (1, 2)),
    sln_json_data TEXT NOT NULL CHECK (json_valid(sln_json_data)),
    create_time TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    update_time TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
