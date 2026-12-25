// Fixture for recreate-added.live.spec.ts: a type change that rebuilds the table, with new fields.
@db.table 'ra_items'
export interface RaItems {
    @meta.id
    id: number.int

    zip: string
}

@db.table 'ra_items'
@db.sync.method 'recreate'
export interface RaItemsGrown {
    @meta.id
    id: number.int

    zip: number.int

    extra: string

    count: number

    tags: string[]

    @db.default.uuid
    token: string

    @db.default.now
    since: number.timestamp

    @db.default 'new'
    state: string

    hint?: string
}

// Without 'recreate': fields that a sync added change their type in place later
@db.table 'ra_plain'
export interface RaPlain {
    @meta.id
    id: number
}

@db.table 'ra_plain'
export interface RaPlainText {
    @meta.id
    id: number

    qty: string

    n: number
}

@db.table 'ra_plain'
export interface RaPlainNumber {
    @meta.id
    id: number

    qty: number

    n: boolean
}
