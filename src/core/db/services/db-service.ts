import Database from "better-sqlite3";

import type { DbResult } from '../../common/types/db-result';
import { DB_RESULT_CODE_OK, DB_RESULT_MESSAGE_OK } from '../../constants/db-result-code';

/** 数据库服务抽象基类。 */
export abstract class DbService
{
    /** 返回该服务的名称标识。 */
    public abstract getServiceName():string

    /** 数据库连接，由 initialize 注入。 */
    protected base_db: Database.Database|null;

    /** 构造时把连接置空。 */
    constructor()
    {
        this.base_db=null;
    }

    /** 保存外部注入的数据库连接。 */
    public initialize(db: Database.Database)
    {
        this.base_db=db;
    }

    /** 构造成功结果。 */
    protected ok<T>(data:T):DbResult<T>
    {
        return { code: DB_RESULT_CODE_OK, success: true, messsage: DB_RESULT_MESSAGE_OK, data };
    }

    /** 构造失败结果。 */
    protected fail<T>(code:number, messsage:string, data:T):DbResult<T>
    {
        return { code, success: false, messsage, data };
    }

    /** LIKE 通配符转义，使百分号与下划线按字面匹配。 */
    protected escapeLikePattern(keyword:string):string
    {
        return keyword.replace(/[\\%_]/g, (char) => `\\${char}`);
    }
}
