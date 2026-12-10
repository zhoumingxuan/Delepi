import { MailConfig } from '../models/mail-config'
import type { RawImapMessage } from './imap-client'
import type { ImapResult } from './imap-result'
import { formatImapSearchDate, imapPollSinceDate, imapSelfTest } from './imap-client'
import type { MailEndpoint } from './mail-endpoint'
import { MailProvider } from './mail-provider'
import type { IncomingMail, MailAccountInfo, MailInitializeOptions, MailSendOptions } from './mail-provider'
import { parseMimeMessage } from '../common/mime-parser'
import { sendSmtpMail } from './smtp-client'
import type { SmtpSendResult } from './smtp-client'

// QQ 邮箱内置服务商实现，IMAP 993 与 SMTP 465 均为隐式 TLS 端点。
export class QQMailProvider extends MailProvider
{
    public readonly config:MailConfig

    private pollTimer:ReturnType<typeof setInterval>|null = null

    private polling:boolean = false

    public constructor()
    {
        super()
        const config = new MailConfig()
        config.providerType = 'qq'
        config.imapHost = 'imap.qq.com'
        config.imapPort = 993
        config.imapEncryption = 'ssl'
        config.smtpHost = 'smtp.qq.com'
        config.smtpPort = 465
        config.smtpEncryption = 'ssl'
        this.config = config
    }

    public async initialize(options:MailInitializeOptions):Promise<ImapResult<MailAccountInfo>>
    {
        this.release()
        const intervalMs = Math.floor(options.pollIntervalMs)
        if (!Number.isFinite(intervalMs) || intervalMs <= 0)
        {
            return { ok:false, stage:'recv', error:`轮询间隔非法（须为正整数毫秒）：${String(options.pollIntervalMs).slice(0, 40)}` }
        }
        const endpoint:MailEndpoint = {
            host:this.config.imapHost,
            port:this.config.imapPort,
            encryption:this.config.imapEncryption,
        }
        const login = await imapSelfTest({
            endpoint,
            mailbox:options.mailbox,
            authCode:options.authCode,
            timeoutMs:options.timeoutMs,
        })
        if (!login.ok)
        {
            return login
        }
        const poll = async ():Promise<void> =>
        {
            if (this.pollTimer === null || this.polling)
            {
                return
            }
            this.polling = true
            try
            {
                const fetched = await imapPollSinceDate({
                    endpoint,
                    mailbox:options.mailbox,
                    authCode:options.authCode,
                    timeoutMs:options.timeoutMs,
                    sinceDate:formatImapSearchDate(new Date()),
                })
                if (!fetched.ok || fetched.data.messages.length === 0 || !options.onMessages)
                {
                    return
                }
                options.onMessages(fetched.data.messages.map((message:RawImapMessage):IncomingMail => ({
                    uid:message.uid,
                    internalDateRaw:message.internalDateRaw,
                    parsed:parseMimeMessage(message.body),
                })))
            }
            finally
            {
                this.polling = false
            }
        }
        this.pollTimer = setInterval(() => { void poll() }, intervalMs)
        return login
    }

    public release():void
    {
        if (this.pollTimer !== null)
        {
            clearInterval(this.pollTimer)
            this.pollTimer = null
        }
    }

    public sendMail(options:MailSendOptions):Promise<SmtpSendResult>
    {
        return sendSmtpMail({
            host:this.config.smtpHost,
            port:this.config.smtpPort,
            encryption:this.config.smtpEncryption,
            mailbox:options.mailbox,
            authCode:options.authCode,
            to:options.to,
            subject:options.subject,
            html:options.html,
            headers:options.headers,
            attachments:options.attachments,
            timeoutMs:options.timeoutMs,
        })
    }
}
