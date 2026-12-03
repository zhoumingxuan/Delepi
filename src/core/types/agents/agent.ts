/**
 * Agent 抽象基类
 *
 * 职责：承载所有 Agent 共有的身份与唯一运行入口。
 */
export abstract class Agent {
  /** Agent 实例身份：编排者固定为 'main'，团队成员恒等于人员昵称。 */
  public abstract readonly agentId: string;

  /** 唯一运行入口：入参出参沿用 object 信封，具体形状由子类按自身契约收窄。 */
  public abstract run(request: object): Promise<object>;
}
