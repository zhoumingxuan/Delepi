import Database from "better-sqlite3";

/** 数据库服务抽象基类。 */
abstract class DbService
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
}