// 全局配置域实体，承载 Python 环境与客户端自动更新相关的配置项。
export class GlobalConfig
{
    public declare useBuiltinPython:boolean

    public declare customPythonPath:string

    public declare updateAutoCheckEnabled:boolean

    public declare updateBaseUrl:string
}
