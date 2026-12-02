// 全局配置域实体，四键取自 Python 环境配置段与客户端自动更新配置段的配置键。
export class GlobalConfig
{
    public declare useBuiltinPython:boolean

    public declare customPythonPath:string

    public declare updateAutoCheckEnabled:boolean

    public declare updateBaseUrl:string
}
