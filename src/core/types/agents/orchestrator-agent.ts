import { Agent } from './agent';

/**
 * OrchestratorAgent 编排者 Agent
 *
 * 职责：承载编排侧固定身份，以及委派、团队人员清单、上下文压缩三项编排契约。
 */
export class OrchestratorAgent extends Agent {
  /** 编排者标识：固定为 'main'。 */
  public readonly agentId: string = 'main';

  /** 运行入口：入参出参沿用 object 信封。 */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }

  /**
   * 委派执行任务给团队成员。
   * 参数含义：taskName 任务名称、nickname 人员昵称、deliveryType 交付类型、
   * deliveryDescription 交付物描述、taskGoal 任务目标、constraints 约束集合、keyContext 关键上下文。
   */
  public delegateExecutor(request: {
    taskName: string;
    nickname: string;
    deliveryType: '线索集合' | '简报' | '权威结论' | '文件链接' | '图片';
    deliveryDescription: string;
    taskGoal: string;
    constraints: readonly string[];
    keyContext: string;
  }): Promise<object> {
    throw new Error('Not implemented');
  }

  /** 团队人员清单：返回启用成员画像的只读快照集合。 */
  public listTeamMembers(): Promise<readonly object[]> {
    throw new Error('Not implemented');
  }

  /** 上下文压缩契约：入参为待压缩上下文信封，出参为压缩结果信封。 */
  public compactContext(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
