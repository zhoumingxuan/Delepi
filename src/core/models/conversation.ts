// 对应 conversations 表的数据行实体。
export class Conversation
{
    public declare id:string

    public title:string = '新对话'

    public is_running:number = 0

    public declare created_at:string

    public declare updated_at:string

    public model_profile_id:string = ''
}
