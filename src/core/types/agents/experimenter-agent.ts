import { TeamMemberAgent } from './team-member-agent';
import type { TeamMemberProfile } from './team-member-agent';

/**
 * ExperimenterAgent 实验员 Agent
 *
 * 职责：承载实验侧的实验契约与工作区准备契约。
 * 约束：人员画像与技能标签由外部注入，类内不声明角色分类与技能标签事实。
 * 约束：本文件只声明成员签名与只读属性，方法体统一以占位错误收敛，不含业务实现。
 * 约束：文件系统能力需注入，不得直接 import node:fs。
 */
export class ExperimenterAgent extends TeamMemberAgent {
  /** 装配人员画像与技能标签。 */
  constructor(profile: TeamMemberProfile, skillTags: readonly string[]) {
    super(profile, skillTags);
  }

  /**
   * 实验契约：返回实验观测与实验结论。
   * 出参含义：observations 观测清单只读快照、conclusion 实验结论。
   * 骨架占位：尚未实现。
   */
  public runExperiment(request: object): Promise<{ observations: readonly string[]; conclusion: string }> {
    throw new Error('Not implemented');
  }

  /**
   * 工作区准备契约：入参为工作区路径契约，文件系统能力需注入、不得直接 import node:fs。
   * 骨架占位：尚未实现。
   */
  public prepareWorkspace(request: { workspacePath: string }): Promise<void> {
    throw new Error('Not implemented');
  }

  /** 运行入口：入参出参沿用 object 信封。骨架占位：尚未实现。 */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
