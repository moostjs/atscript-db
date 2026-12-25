// Fixture for sync-object-to-column.spec.ts: an object field that moves into one column.
@db.table 'oc_accounts'
export interface OcPlain {
    @meta.id
    id: number

    cred?: { user: string, pwd: string }
}

@db.table 'oc_accounts'
export interface OcEncrypted {
    @meta.id
    id: number

    @db.encrypted
    cred?: { user: string, pwd: string }
}

@db.table 'oc_accounts'
export interface OcJson {
    @meta.id
    id: number

    @db.json
    cred?: { user: string, pwd: string }
}
