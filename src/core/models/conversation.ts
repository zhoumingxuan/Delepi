// 对应 conversations 表（schema.sql L15-L23）的对话行实体。
export class Conversation
{
    public declare id:string

    public title:string = '新对话'

    public is_running:number = 0

    public declare created_at:string

    public declare updated_at:string

    public model_profile_id:string = ''
}
