export interface IConfigComponent {
  toJsonString(): string;
  getName(): string;
}

/**
 * ConfigComponent 配置组件泛型类
 *
 * 职责：以单一数据载体承载指定类型的配置，并提供 JSON 字符串表示。
 */
export class ConfigComponent<T> implements IConfigComponent {
  /** 配置数据载体：由构造器注入。 */
  public data: T;

  /** 注入配置数据。 */
  constructor(data: T) {
    this.data = data;
  }

  /** 输出配置数据的 JSON 字符串表示。 */
  public toJsonString(): string {
    return JSON.stringify(this.data);
  }

  public getName(): string {
    throw new Error('Not implemented');
  }
}
