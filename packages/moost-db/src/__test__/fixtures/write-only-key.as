// Fixture for write-only-key.spec.ts: a unique `@db.writeOnly` key, alone and
// as a part of a compound one, next to a readable unique key.

@db.table 'wo_key_users'
export interface WoKeyUser {
    @meta.id
    id: number

    @db.index.unique
    email: string

    name: string

    @db.index.unique 'by_store_card'
    store?: string

    @db.writeOnly
    @db.index.unique
    pin?: string

    @db.writeOnly
    @db.index.unique 'by_store_card'
    card?: string
}

// Its rows are the table's, and so are its keys
@db.view 'wo_key_user_rows'
@db.view.for WoKeyUser
@db.view.writable
export interface WoKeyUserRow extends WoKeyUser {}
