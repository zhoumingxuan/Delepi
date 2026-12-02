// 对应 team_member_skills 表（schema.sql L92-L96）的成员技能行实体。
export class TeamMemberSkill
{
    public nickname:string|null = null

    public skill_tag:string|null = null

    public declare created_at:string|null
}
