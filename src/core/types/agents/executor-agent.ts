import { TeamMemberAgent } from './team-member-agent';
import type { TeamMemberProfile } from './team-member-agent';

/**
 * ExecutorAgent 执行者 Agent
 *
 * 职责：承载执行侧的执行工具清单契约与运行入口。
 * 约束：人员画像与技能标签由外部注入，类内不声明角色分类与技能标签事实。
 * 约束：本文件只声明成员签名与只读属性，方法体统一以占位错误收敛，不含业务实现。
 */
export class ExecutorAgent extends TeamMemberAgent {
  /** 装配人员画像与技能标签。 */
  constructor(profile: TeamMemberProfile, skillTags: readonly string[]) {
    super(profile, skillTags);
  }

  /** 执行工具名清单只读快照：十个内置执行工具名。 */
  public listExecutorTools(): readonly string[] {
    return [
      'fs_search',
      'fs_list',
      'fs_stat',
      'read_file',
      'fs_append_text',
      'use_script_tool',
      'run_with_python',
      'inspect_media',
      'run_shell',
      'query_skill',
    ];
  }

  /** 运行入口：入参出参沿用 object 信封。骨架占位：尚未实现。 */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
