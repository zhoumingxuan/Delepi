import { TeamMemberAgent } from './team-member-agent';
import type { TeamMemberProfile } from './team-member-agent';

/**
 * DesignerAgent 设计师 Agent
 *
 * 职责：承载设计侧的设计契约，交付类型限定为图片与文件链接两类。
 * 约束：人员画像与技能标签由外部注入，类内不声明角色分类与技能标签事实。
 * 约束：本文件只声明成员签名与只读属性，方法体统一以占位错误收敛，不含业务实现。
 */
export class DesignerAgent extends TeamMemberAgent {
  /** 装配人员画像与技能标签。 */
  constructor(profile: TeamMemberProfile, skillTags: readonly string[]) {
    super(profile, skillTags);
  }

  /** 交付类型限定：图片、文件链接两类。 */
  public readonly deliveryTypes: readonly ('图片' | '文件链接')[] = ['图片', '文件链接'];

  /**
   * 设计契约：返回设计物与设计说明。
   * 出参含义：artifacts 设计物清单只读快照、description 设计说明。
   * 骨架占位：尚未实现。
   */
  public design(request: object): Promise<{ artifacts: readonly string[]; description: string }> {
    throw new Error('Not implemented');
  }

  /** 运行入口：入参出参沿用 object 信封。骨架占位：尚未实现。 */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
