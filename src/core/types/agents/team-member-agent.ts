import { Agent } from './agent';

/**
 * TeamMemberProfile 团队成员人员画像
 *
 * 职责：承载团队成员的身份与角色事实，作为外部传入的人员画像口径。
 * 约束：字段口径与既有人员列表项同构，真源为数据库人员记录，继承链上不得再声明同名事实。
 * 约束：由调用方装配后注入，禁止反向 import 仓储层类型。
 */
export interface TeamMemberProfile {
  /** 人员昵称：应用层唯一身份键。 */
  readonly nickname: string;

  /** 角色类型：1 执行者、2 审核者、3 研究者、4 实验员、5 设计师；null 表示未归属团队角色。 */
  readonly roleType: number | null;

  /** 角色中文标签：取值必须与既有角色映射表一致。 */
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

  /** 技能标签只读快照：取值必须是内置标签集合的语义子集，不允许新增标签。 */
  readonly skillTags: readonly string[];

  /** 创建时间。 */
  readonly createdAt: string | null;

  /** 更新时间。 */
  readonly updatedAt: string | null;
}

/**
 * TeamMemberAgent 团队成员抽象类
 *
 * 职责：在 Agent 之上补充团队成员共有的身份装配，技能与画像均由外部注入。
 * 约束：agentId 恒等于 profile.nickname；roleType、roleLabel、isMultiTaskParallel 只经 profile 读取。
 * 约束：构造器只做字段装配，不承载任何业务逻辑。
 */
export abstract class TeamMemberAgent extends Agent {
  /** 人员画像只读快照：外部注入，字段口径见 TeamMemberProfile。 */
  public readonly profile: TeamMemberProfile;

  /** 技能标签只读快照：外部注入，类内不再硬编码。 */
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
