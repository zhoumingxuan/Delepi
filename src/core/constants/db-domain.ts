/** 新建会话的默认标题。 */
export const DEFAULT_CONVERSATION_TITLE = '新对话';

/** 上下文压缩的进行中状态值。 */
export const CONTEXT_COMPRESSION_STATUS_RUNNING = 'running';

/** 上下文压缩的已完成状态值。 */
export const CONTEXT_COMPRESSION_STATUS_COMPLETED = 'completed';

/** 记忆类型：知识。 */
export const MEMORY_TYPE_KNOWLEDGE = '知识';

/** 记忆类型：沉淀经验。 */
export const MEMORY_TYPE_EXPERIENCE = '沉淀经验';

/** 记忆关联允许的目标类型：键为来源类型，值为允许关联的目标类型集合。 */
export const MEMORY_RELATION_ALLOWED_TARGETS: Readonly<Record<string, readonly string[]>> = {
  [MEMORY_TYPE_KNOWLEDGE]: [MEMORY_TYPE_KNOWLEDGE],
  [MEMORY_TYPE_EXPERIENCE]: [MEMORY_TYPE_EXPERIENCE, MEMORY_TYPE_KNOWLEDGE],
};
