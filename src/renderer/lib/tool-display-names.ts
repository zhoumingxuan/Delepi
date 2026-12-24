/**
 * 工具显示名解析（渲染端唯一来源）
 *
 * - 内置中文显示名兜底映射（BUILTIN_TOOL_DISPLAY_NAMES）：read_file / fs_search 等为主智能体直接调用；
 *   当前渲染端无 toolSummaries 数据源——全树仅消费侧引用、无提供方，ChatShell 未向 ChatArea 传参——
 *   无匹配摘要时经本映射兜底显示中文名。
 * - 文件与目录类文案与主进程 src/main/constants/agent.ts 的 EXECUTOR_TOOL_PROGRESS_NAMES 保持同源一致；
 *   记忆三件套 query_memories / record_memories 按前端展示口径显示为「读取记忆」「写入记忆」。
 * - delegate_executor 不纳入本映射——委派链路显示行为保持零回归。
 * - 消费方：ChatMessageContent 主路径、ToolCallCard 兜底路径、ToolCallGroupCard 统计路径（三者同一来源）。
 *   本模块不依赖任何组件：避免 ToolCallCard ↔ ChatMessageContent 互相导入形成循环依赖。
 */

/** 工具摘要（用于把 toolCall.name 解析为 displayName；由调用方传入 config?.tools） */
export interface ToolSummary {
  name: string;
  displayName?: string;
  description: string;
  enabledByDefault: boolean;
}

/** 内置工具中文显示名（只读；键为工具注册名，值为界面展示名） */
export const BUILTIN_TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  delegate_executor: '委派任务',
  read_file: '文件读取',
  fs_search: '文件系统搜索',
  fs_list: '目录列表',
  fs_stat: '路径详情',
  fs_edit_text: '文本编辑',
  fs_append_text: '文本追加',
  computer_screenshot: '桌面截图',
  computer_mouse: '鼠标操作',
  computer_keyboard: '键盘输入',
  computer_window: '窗口管理',
  git: 'Git 版本管理',
  mcp: 'MCP 工具查询和调用',
  read_skill_maintenance_rules: '读取扩展技能维护规则',
  query_skill: '技能查询',
  query_memories: '读取记忆',
  record_memories: '写入记忆',
  delete_memories: '删除记忆',
  send_email: '发送邮件',
  authoritative_brief_write: '权威简报写入',
  authoritative_brief_read: '权威简报读取',
  write_task_log: '写入任务日志',
};

/** 解析工具显示名：toolSummaries 命中优先 → 内置中文映射 → 原始工具名 */
export function resolveToolDisplayName(
  toolName: string,
  toolSummaries?: ToolSummary[],
): string {
  const matchedTool = toolSummaries?.find((tool) => tool.name === toolName);
  const displayName = matchedTool?.displayName?.trim();
  return displayName || BUILTIN_TOOL_DISPLAY_NAMES[toolName] || toolName;
}


export function pickTaskTitleFromArguments(rawArguments: string): string | null {
  try {
    const args = JSON.parse(rawArguments);
    for (const candidate of [args?.task_name, args?.taskname, args?.taskName]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
  } catch { /* 流式参数可能尚不完整 */ }
  return null;
}
