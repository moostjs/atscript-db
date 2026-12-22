@db.table 'wo_mailers'
export interface WoMailer {
    @meta.id
    id: number

    smtp?: {
        host: string
        port?: number
        @db.writeOnly
        password?: string
        auth?: {
            user: string
            @db.writeOnly
            pass: string
        }
        tls?: {
            mode: string
            note?: string
        }
    }

    // a required object with a secret inside an optional one
    relay?: {
        host: string
        auth: {
            user: string
            @db.writeOnly
            pass: string
        }
    }

    // sealed as a whole: its fields are write-only too
    @db.writeOnly
    vault?: {
        a?: string
        b?: string
    }

    // stored on every row: the secret is always there
    login: {
        name: string
        @db.writeOnly
        secret: string
    }

    @db.patch.strategy 'merge'
    merged?: {
        host: string
        @db.writeOnly
        password: string
    }

    keys: {
        @expect.array.key
        id: string
        label?: string
        @db.writeOnly
        secret: string
        cfg?: {
            url: string
            note?: string
            @db.writeOnly
            token: string
        }
    }[]
}

@db.table 'wo_owners'
export interface WoOwner {
    @meta.id
    id: number
    name: string
    @db.rel.FK
    mailerId: WoMailer.id
    @db.rel.to
    mailer?: WoMailer
}
