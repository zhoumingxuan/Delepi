import type { ImapResult } from './imap-client'
import type { ParsedMimeMessage } from '../common/mime-parser'
import type { SmtpAttachmentInput, SmtpHeaderInput, SmtpSendResult } from './smtp-client'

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
