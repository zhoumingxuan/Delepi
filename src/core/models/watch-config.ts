// 值守模式配置域实体，五键取自 config.ts 的值守模式配置段。
export class WatchConfig
{
    public declare watchEnabled:boolean

    public declare watchMailboxAddress:string

    public declare watchMailboxAuthCode:string

    public declare watchPollIntervalMinutes:number

    public declare watchReceiptRecipient:string
}
