import { TeamMemberAgent } from './team-member-agent';
import type { TeamMemberProfile } from './team-member-agent';

/**
 * ReviewerAgent 审核者 Agent
 *
 * 职责：承载审核侧的审核契约与交付核验契约。
 * 约束：人员画像与技能标签由外部注入，类内不声明角色分类与技能标签事实。
 * 约束：本文件只声明成员签名与只读属性，方法体统一以占位错误收敛，不含业务实现。
 */
export class ReviewerAgent extends TeamMemberAgent {
  /** 装配人员画像与技能标签。 */
  constructor(profile: TeamMemberProfile, skillTags: readonly string[]) {
    super(profile, skillTags);
  }

  /**
   * 审核契约：按审核准则给出通过结论与问题清单。
   * 出参含义：passed 是否通过、issues 问题清单只读快照。
   * 骨架占位：尚未实现。
   */
  public review(request: object): Promise<{ passed: boolean; issues: readonly string[] }> {
    throw new Error('Not implemented');
  }

  /**
   * 交付核验契约：按交付类型核验交付物完整性。
   * 入参含义：deliveryType 交付类型、localFiles 交付物本地路径集合。
   * 出参含义：complete 是否完整、missing 缺失项只读快照。
   * 骨架占位：尚未实现。
   */
  public verifyDelivery(request: {
    deliveryType: '线索集合' | '简报' | '权威结论' | '文件链接' | '图片';
    localFiles: readonly string[];
  }): Promise<{ complete: boolean; missing: readonly string[] }> {
    throw new Error('Not implemented');
  }

  /** 运行入口：入参出参沿用 object 信封。骨架占位：尚未实现。 */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
