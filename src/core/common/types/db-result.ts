/** core 层通用数据库返回结构类型定义 */

/** 数据库操作结果封装 */
export interface DbResult<T> {
  /** 状态码，0表示成功，其他情况表示错误码 */
  code: number;

  /** 是否成功。 */
  success: boolean;

  /** 提示信息。 */
  messsage: string;

  /** 业务数据。 */
  data: T;
}
