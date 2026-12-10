import type { ImapResult } from './imap-result'
import type { ParsedMimeMessage } from '../common/mime-parser'
import type { SmtpAttachmentInput, SmtpHeaderInput, SmtpSendResult } from './smtp-client'

/** 邮箱服务商类型：'qq' 为内置 QQ 邮箱端点，'custom' 为自定义端点 */
export type MailProviderType = 'qq' | 'custom'

/** 邮件端点加密方式：'ssl' 为隐式 TLS，'starttls' 为明文建连后升级为 TLS */
export type MailSocketEncryption = 'ssl' | 'starttls'

export interface MailAccountInfo
{
    uidvalidity:number

    uidnext:number
}

export interface IncomingMail
{
    uid:number

    internalDateRaw:string

    parsed:ParsedMimeMessage
}

export interface MailInitializeOptions
{
    mailbox:string

    authCode:string

    pollIntervalMs:number

    onMessages?:(messages:IncomingMail[]) => void

    timeoutMs?:number
}

export interface MailSendOptions
{
    mailbox:string

    authCode:string

    to:string

    subject:string

    html:string

    headers?:SmtpHeaderInput[]

    attachments?:SmtpAttachmentInput[]

    timeoutMs?:number
}

export abstract class MailProvider
{
    public abstract initialize(options:MailInitializeOptions):Promise<ImapResult<MailAccountInfo>>

    public abstract release():void

    public abstract sendMail(options:MailSendOptions):Promise<SmtpSendResult>
}
