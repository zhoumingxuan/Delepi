import { Agent } from './agent';

/**
 * TeamMemberProfile 团队成员人员画像
 *
 * 职责：承载团队成员的身份与角色事实。
 */
export interface TeamMemberProfile {
  /** 人员昵称：应用层唯一身份键。 */
  readonly nickname: string;

  /** 角色类型：1 执行者、2 审核者、3 研究者、4 实验员、5 设计师；null 表示未归属团队角色。 */
  readonly roleType: number | null;

  /** 角色中文标签。 */
  readonly roleLabel: string;

  /** 专业方向。 */
  readonly profession: string;

  /** 职责说明。 */
  readonly duty: string;

  /** 是否支持多任务并行。 */
  readonly isMultiTaskParallel: boolean;

  /** 人员状态码。 */
  readonly status: number | null;

  /** 是否启用。 */
  readonly enabled: boolean;

  /** 技能标签只读快照。 */
  readonly skillTags: readonly string[];

  /** 创建时间。 */
  readonly createdAt: string | null;

  /** 更新时间。 */
  readonly updatedAt: string | null;
}

/**
 * TeamMemberAgent 团队成员抽象类
 *
 * 职责：在 Agent 之上补充团队成员共有的身份装配。
 */
export abstract class TeamMemberAgent extends Agent {
  /** 人员画像只读快照：外部注入，字段口径见 TeamMemberProfile。 */
  public readonly profile: TeamMemberProfile;

  /** 技能标签只读快照：外部注入。 */
  public readonly skillTags: readonly string[];

  /** 装配人员画像与技能标签。 */
  protected constructor(profile: TeamMemberProfile, skillTags: readonly string[]) {
    super();
    this.profile = profile;
    this.skillTags = skillTags;
  }

  /** 身份标识恒等于人员昵称。 */
  public get agentId(): string {
    return this.profile.nickname;
  }
}
