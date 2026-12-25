// key-length.spec.ts / key-length.live.spec.ts: rule 3's key length follows
// the indexes — a text field without a length is NVARCHAR(255) while indexed,
// NVARCHAR(MAX) otherwise.

@db.table 'kl_users'
export interface KlUser {
    @meta.id
    id: number

    email: string

    nick?: string
}

@db.table 'kl_users'
export interface KlUserIndexed {
    @meta.id
    id: number

    @db.index.unique 'kl_email'
    email: string

    nick?: string
}
