import type { MailSocketEncryption } from './mail-provider'

export interface MailEndpoint
{
    host:string

    port:number

    encryption:MailSocketEncryption
}
