import { Agent } from './agent';

/**
 * OrchestratorAgent 编排者 Agent
 *
 * 职责：承载编排侧固定身份，以及委派、团队人员清单、上下文压缩三项编排契约。
 * 约束：本文件只声明成员签名与只读属性，方法体统一以占位错误收敛，不含业务实现。
 * 约束：角色分类、技能标签、运行期状态不属于本层契约，本类不再声明。
 */
export class OrchestratorAgent extends Agent {
  /** 编排者标识：固定为 'main'，与既有主智能体语义一致。 */
  public readonly agentId: string = 'main';

  /**
   * 运行入口：入参出参沿用 object 信封，
   * 后续按主智能体契约收窄为 MainAgentOptions / MainAgentResult。
   * 骨架占位：尚未实现。
   */
  public run(request: object): Promise<object> {
    throw new Error('Not implemented');
  }

  /**
   * 委派执行任务给团队成员：语义对应既有 delegate_executor 工具契约。
   * 参数含义：taskName 任务名称、nickname 人员昵称、deliveryType 交付类型、
   * deliveryDescription 交付物描述、taskGoal 任务目标、constraints 约束集合、keyContext 关键上下文。
   * 骨架占位：尚未实现。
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

  /**
   * 团队人员清单：返回启用成员画像的只读快照集合。
   * 骨架占位：尚未实现。
   */
  public listTeamMembers(): Promise<readonly object[]> {
    throw new Error('Not implemented');
  }

  /**
   * 上下文压缩契约：入参为待压缩上下文信封，出参为压缩结果信封。
   * 骨架占位：尚未实现。
   */
  public compactContext(request: object): Promise<object> {
    throw new Error('Not implemented');
  }
}
