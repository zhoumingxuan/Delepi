// 对应 memory_relations 表（schema.sql L120-L125）的记忆关联行实体。
export class MemoryRelation
{
    public declare memory_id:number

    public declare related_memory_id:number

    public declare created_at:string
}
