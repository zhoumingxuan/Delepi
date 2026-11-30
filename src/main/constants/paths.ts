/**
 * 路径相关常量
 * 归集自 sqlite-adapter.ts、storage-paths.ts、main/index.ts、run-with-python.ts
 */

// ============================================================
// 数据库路径
// ============================================================

/** 数据库文件名 */
export const DB_FILE_NAME = 'delepi.db';

/** 数据目录名 */
export const DATA_DIR_NAME = 'data';

// ============================================================
// 存储目录名
// ============================================================

/** 客户端本地数据根目录名 */
export const BIN_DIR_NAME = 'bin';

/** 会话目录名 */
export const CONVERSATIONS_DIR_NAME = 'conversations';

/** 输出目录名 */
export const OUTPUT_DIR_NAME = 'output';

/** 上传目录名 */
export const UPLOADS_DIR_NAME = 'uploads';

/** 经验库根目录名（use_script_tool 门面工具的沉淀载体目录，与 skills/ 并排） */
export const SCRIPTS_TOOLS_DIR_NAME = 'script-tools';

/** 记忆读取日志目录名（查询记录 JSONL，按读取日分文件） */
export const MEMORY_READ_LOG_DIR_NAME = 'memory-read-logs';

/** 人员专属技能库根目录名（每个人员一个子目录，内含 skills 子目录；运行时落 userData） */
export const ROLES_DIR_NAME = 'roles';

/** 人员专属技能库内每个人员目录下的技能子目录名（固定名） */
export const ROLE_SKILLS_DIR_NAME = 'skills';

/** 人员专属技能元信息文件名（固定名，skill.yaml） */
export const ROLE_SKILL_META_FILE_NAME = 'skill.yaml';

/** 人员专属技能正文文件名（固定名，index.md） */
export const ROLE_SKILL_BODY_FILE_NAME = 'index.md';

// ============================================================
// 文件名
// ============================================================

/** manifest 文件名 */
export const MANIFEST_FILE_NAME = 'manifest.json';

/** 经验工具库协议文件名（固定名，protocol.yaml） */
export const SCRIPT_TOOL_PROTOCOL_FILE_NAME = 'protocol.yaml';

/** 经验工具库统一调用入口文件名（固定名，main.py） */
export const SCRIPT_TOOL_ENTRY_FILE_NAME = 'main.py';

// ============================================================
// Electron 路径段
// ============================================================

/** preload 路径段 */
export const PRELOAD_PATH_SEGMENT = 'preload';

/** preload 文件名 */
export const PRELOAD_FILE_NAME = 'preload.js';

/** renderer 路径段 */
export const RENDERER_PATH_SEGMENT = 'renderer';

/** renderer 入口文件名 */
export const RENDERER_INDEX_FILE = 'index.html';

// ============================================================
// Python 缓存
// ============================================================

/** Python 缓存目录名 */
export const PYCACHE_DIR_NAME = '__pycache__';
