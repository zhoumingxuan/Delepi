import { TeamMemberAgent } from './team-member-agent';
import type { TeamMemberProfile } from './team-member-agent';

/**
 * ExperimenterAgent 实验员 Agent
 *
 * 职责：承载实验侧的实验契约与工作区准备契约。
 */
export class ExperimenterAgent extends TeamMemberAgent {
  /** 装配人员画像与技能标签。 */
  constructor(profile: TeamMemberProfile, skillTags: readonly string[]) {
    super(profile, skillTags);
  }

  /**
   * 实验契约：返回实验观测与实验结论。
   * 出参含义：observations 观测清单只读快照、conclusion 实验结论。
   */
  public runExperiment(request: object): Promise<{ observations: readonly string[]; conclusion: string }> {
    throw new Error('Not implemented');
  }

  /** 工作区准备契约：入参为工作区路径。 */
  public prepareWorkspace(request: { workspacePath: string }): Promise<void> {
    throw new Error('Not implemented');
  }

  /** 运行入口：入参出参沿用 object 信封。 */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
