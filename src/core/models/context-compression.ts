// 对应 context_compressions 表的数据行实体。
export class ContextCompression
{
    public declare id:string

    public declare conversation_id:string

    public declare max_message_seq:number

    public status:'running'|'completed' = 'running'

    public context_text:string = ''

    public declare created_at:string

    public finished_at:string|null = null
}
