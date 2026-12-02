// 本地配置方案（sln_type=1）的 sln_json_data 结构，槽位键取自 config.ts 并含 visionEnabled。
import { ConfigSolution } from '../config/config-solution'

export class LocalConfigSolution extends ConfigSolution
{
    public declare mainModelBaseUrl:string

    public declare mainModelApiKey:string

    public declare mainModelName:string

    public declare mainModelMultimodal:boolean

    public declare mainThinkingLevel:''|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'

    public declare mainModelProtocol?:'cc'|'responses'

    public declare executorModelBaseUrl:string

    public declare executorModelApiKey:string

    public declare executorModelName:string

    public declare executorThinkingLevel:''|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'

    public declare executorContextCompressionThreshold:''|'64K'|'128K'|'256K'

    public declare executorModelProtocol?:'cc'|'responses'

    public declare visionLlmBaseUrl:string

    public declare visionLlmApiKey:string

    public declare visionLlmModel:string

    public declare visionEnabled:boolean

    public getSolutionType():string
    {
        return 'local';
    }
}
