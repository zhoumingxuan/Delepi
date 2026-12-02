// 对应 messages 表（schema.sql L28-L37）的消息行实体。
export class Message
{
    public declare id:string

    public declare conversation_id:string

    public declare seq:number

    public declare role:'user'|'assistant'|'tool'

    public declare payload_json:string

    public declare created_at:string
}
