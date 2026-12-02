import type { MailSocketEncryption } from '../../shared/types/config'

export interface MailEndpoint
{
    host:string

    port:number

    encryption:MailSocketEncryption
}
