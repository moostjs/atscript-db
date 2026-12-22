// Fixture for write-only-patch-server.spec.ts — `@db.writeOnly` and
// `@db.ignore` fields inside objects and keyed-array items a patch replaces.

@db.table 'wp_mailers'
export interface WpMailer {
    @meta.id
    id: number

    @db.column 'mail_server'
    smtp?: {
        host: string
        port?: number
        @db.writeOnly
        password?: string
        auth?: {
            user: string
            note?: string
            @db.writeOnly
            pass: string
        }
        @db.ignore
        cache?: string
    }

    // sealed as a whole: its fields are write-only too
    @db.writeOnly
    vault?: {
        a?: string
        b?: string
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

    @db.patch.strategy 'merge'
    merged?: {
        @expect.array.key
        id: string
        label?: string
        @db.writeOnly
        secret?: string
        cfg?: {
            url: string
            note?: string
            @db.writeOnly
            token?: string
        }
    }[]
}
