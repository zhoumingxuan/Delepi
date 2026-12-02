// 对应 team_members 表（schema.sql L78-L87）的团队成员行实体。
export class TeamMember
{
    public nickname:string|null = null

    public role_type:number|null = null

    public profession:string|null = null

    public duty:string|null = null

    public is_multi_task_parallel:number = 1

    public status:number|null = null

    public declare created_at:string|null

    public declare updated_at:string|null
}
