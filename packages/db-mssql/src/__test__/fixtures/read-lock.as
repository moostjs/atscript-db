// Locking reads (read-lock.spec.ts, read-lock.live.spec.ts): the tables of
// the shared read-lock cases (db/test-kit/read-lock-cases.ts), and a row of
// arrays that parallel operator patches change.

@db.table 'lk_items'
export interface LkItem {
    @meta.id
    id: number.int

    @db.index.unique 'lk_items_sku'
    sku: string

    qty: number.int
}

@db.table 'lk_notes'
export interface LkNote {
    @meta.id
    id: number.int

    @db.rel.FK
    itemId: LkItem.id

    @db.rel.to
    item?: LkItem

    text: string
}

// A numeric unique key a scalar id can also match
@db.table 'lk_codes'
export interface LkCode {
    @meta.id
    id: number.int

    @db.index.unique 'lk_codes_code'
    code: number.int

    label: string
}

@db.table 'lk_tagged'
export interface LkTagged {
    @meta.id
    id: number.int

    name: string

    tags: string[]
}
