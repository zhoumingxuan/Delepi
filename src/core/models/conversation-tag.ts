// 对应 conversation_tags 表（schema.sql L60-L66）的对话标签行实体。
export class ConversationTag
{
    public declare id:number

    public declare conversation_id:string

    public declare tag:string

    public declare created_at:string
}
