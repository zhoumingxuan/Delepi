// 值守模式配置域实体，承载值守模式相关的配置项。
export class WatchConfig
{
    public declare watchEnabled:boolean

    public declare watchMailboxAddress:string

    public declare watchMailboxAuthCode:string

    public declare watchPollIntervalMinutes:number

    public declare watchReceiptRecipient:string
}
