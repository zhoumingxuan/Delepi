// 对应 memories 表（schema.sql L106-L114）的记忆行实体。
export class Memory
{
    public declare id:number

    public declare type:'知识'|'沉淀经验'

    public declare title:string

    public declare content:string

    public declare applicable_scenes:string

    public declare created_at:string

    public last_queried_at:string|null = null
}
