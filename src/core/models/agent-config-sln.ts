// 对应 agent_config_sln 表的数据行实体。
export class AgentConfigSln
{
    public declare id:string

    public declare sln_name:string

    public declare sln_type:1|2

    public declare sln_json_data:string

    public declare create_time:string

    public declare update_time:string
}
