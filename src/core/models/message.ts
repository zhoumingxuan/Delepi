// 对应 messages 表的数据行实体。
export class Message
{
    public declare id:string

    public declare conversation_id:string

    public declare seq:number

    public declare role:'user'|'assistant'|'tool'

    public declare payload_json:string

    public declare created_at:string
}
