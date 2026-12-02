/**
 * 核心层常量：内置执行子智能体任务标签。
 * 唯一定义来源（core 层字面值，9 项，元素、顺序、项数只读锁定：一字不动、不可删除）；
 * 主进程常量层 src/main/constants/agent.ts 由此再导出，core 层不反向依赖 main 层。
 */
export const BUILTIN_EXECUTOR_TASK_TAGS = [
  '问题诊断',
  '自动化交互',
  '用例编写',
  '用例执行',
  '执行变更',
  '调查研究',
  '文书编写',
  '方案设计',
  '视觉设计',
] as const;
