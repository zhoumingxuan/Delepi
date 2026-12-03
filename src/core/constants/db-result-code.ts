/** 数据库操作成功状态码。 */
export const DB_RESULT_CODE_OK = 0;

/** 入参非法状态码。 */
export const DB_RESULT_CODE_INVALID_ARGUMENT = 1001;

/** 目标记录不存在状态码。 */
export const DB_RESULT_CODE_NOT_FOUND = 1002;

/** 记录已存在或与既有数据冲突状态码。 */
export const DB_RESULT_CODE_CONFLICT = 1003;

/** 数据库连接未就绪状态码。 */
export const DB_RESULT_CODE_DB_UNAVAILABLE = 1004;

/** 读取失败状态码。 */
export const DB_RESULT_CODE_READ_FAILED = 1005;

/** 写入失败状态码。 */
export const DB_RESULT_CODE_WRITE_FAILED = 1006;

/** 当前状态不允许执行该动作的状态码。 */
export const DB_RESULT_CODE_INVALID_STATE = 1007;

/** 操作成功时的提示信息。 */
export const DB_RESULT_MESSAGE_OK = '成功';

/** 数据库连接未就绪时的提示信息。 */
export const DB_RESULT_MESSAGE_DB_UNAVAILABLE = '数据库连接未初始化';
