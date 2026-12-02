import type { MailProviderType, MailSocketEncryption } from '../../shared/types/config'

// 邮件服务商配置域实体，七键为服务商类型、IMAP 端点与 SMTP 端点。
export class MailConfig
{
    public declare providerType:MailProviderType

    public declare imapHost:string

    public declare imapPort:number

    public declare imapEncryption:MailSocketEncryption

    public declare smtpHost:string

    public declare smtpPort:number

    public declare smtpEncryption:MailSocketEncryption
}
