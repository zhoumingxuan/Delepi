-- ============================================================================
-- SQLite 数据库 Schema
-- 自动生成，请勿手动编辑
-- 包含 10 张表和 8 条索引，全部使用 IF NOT EXISTS
-- ============================================================================

-- PRAGMA 配置（仅在新数据库创建时执行）
PRAGMA foreign_keys = OFF;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

-- ============================================================================
-- 1. 对话表
-- ============================================================================
CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '新对话',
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
-- 5. 对话标签表（方向3：对话列表自定义标签，独立新表零迁移）
-- ============================================================================
CREATE TABLE IF NOT EXISTS conversation_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    UNIQUE (conversation_id, tag)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    updated_at TEXT NOT NULL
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
    type TEXT NOT NULL CHECK (type IN ('知识', '沉淀经验')),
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
-- 10. 配置方案表（AI 配置方案：sln_type 1=本地配置、2=远端配置；仅建结构，不含任何数据行）
-- ============================================================================
CREATE TABLE IF NOT EXISTS agent_config_sln (
    id TEXT PRIMARY KEY,
    sln_name TEXT NOT NULL,
    -- sln_type int 枚举：1=本地配置、2=远端配置
    sln_type INTEGER NOT NULL CHECK (sln_type IN (1, 2)),
    sln_json_data TEXT NOT NULL CHECK (json_valid(sln_json_data)),
    create_time TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    update_time TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ============================================================================
-- 索引
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations(updated_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conversation_seq ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_context_compressions_conversation_max_seq ON context_compressions(conversation_id, max_message_seq DESC);
CREATE INDEX IF NOT EXISTS idx_context_compressions_conversation_status ON context_compressions(conversation_id, status);
CREATE INDEX IF NOT EXISTS idx_conversation_tags_conversation ON conversation_tags(conversation_id);
CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(COALESCE(last_queried_at, created_at) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);
CREATE INDEX IF NOT EXISTS idx_memory_relations_related ON memory_relations(related_memory_id);
