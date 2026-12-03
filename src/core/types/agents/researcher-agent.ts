import { TeamMemberAgent } from './team-member-agent';
import type { TeamMemberProfile } from './team-member-agent';

/**
 * ResearcherAgent 研究者 Agent
 *
 * 职责：承载研究侧的调查研究契约与运行入口。
 */
export class ResearcherAgent extends TeamMemberAgent {
  /** 装配人员画像与技能标签。 */
  constructor(profile: TeamMemberProfile, skillTags: readonly string[]) {
    super(profile, skillTags);
  }

  /**
   * 研究契约：返回研究发现与来源清单。
   * 出参含义：findings 发现清单只读快照、sources 来源清单只读快照。
   */
  public research(request: object): Promise<{ findings: readonly string[]; sources: readonly string[] }> {
    throw new Error('Not implemented');
  }

  /** 运行入口：入参出参沿用 object 信封。 */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
