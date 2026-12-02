// 配置方案抽象基类，仅以 getSolutionType 统一暴露方案类型标识。
export abstract class ConfigSolution
{
    public abstract getSolutionType():string
}
