@db.table 'enc_partners'
export interface EncPartner {
    @meta.id
    id: string

    legalName: string

    @db.encrypted
    apiToken?: string

    @db.encrypted
    creditCredentials?: {
        user: string
        pwd: string
    }

    @db.encrypted
    pinCode?: number

    @db.encrypted
    isVip?: boolean

    @db.encrypted
    tags?: string[]
}

@db.table 'enc_generated'
export interface EncGenerated {
    @meta.id
    id: number

    @db.encrypted
    @db.default.uuid
    secret: string

    @db.default.uuid
    plain: string
}

@db.table 'enc_now_text'
export interface NowText {
    @meta.id
    id: number

    @db.default.now
    at: string

    @db.default.now
    ms: number
}
