// recreate-own.live.spec.ts: a rebuild ('recreate') keeps what somebody
// added to the table by hand. In a schema of its own.

@db.table 'ro_items'
@db.schema 'ro_s'
export interface RoItemV1 {
    @meta.id
    id: number.int

    @expect.maxLength 50
    name: string

    qty: number.int

    @expect.maxLength 50
    note?: string

    code?: number.int
}

// code: an integer becomes a float
@db.table 'ro_items'
@db.schema 'ro_s'
@db.sync.method 'recreate'
export interface RoItemV2 {
    @meta.id
    id: number.int

    @expect.maxLength 50
    name: string

    qty: number.int

    @expect.maxLength 50
    note?: string

    code?: number
}

// code: a float becomes text; note is dropped
@db.table 'ro_items'
@db.schema 'ro_s'
@db.sync.method 'recreate'
export interface RoItemV3 {
    @meta.id
    id: number.int

    @expect.maxLength 50
    name: string

    qty: number.int

    code?: string
}

// The last cases, on tables of their own in dbo: a DENY, an unreadable
// trigger head, triggers with comments glued to the table's name, inbound
// foreign keys disabled or untrusted.
@db.table 'ro_more'
export interface RoMoreV1 {
    @meta.id
    id: number.int

    qty: number.int

    code?: number.int
}

// code: an integer becomes a float
@db.table 'ro_more'
@db.sync.method 'recreate'
export interface RoMoreV2 {
    @meta.id
    id: number.int

    qty: number.int

    code?: number
}

// A ledger table made by hand with RoMoreV1's columns; the model rebuilds it
@db.table 'ro_ledger'
@db.sync.method 'recreate'
export interface RoLedger {
    @meta.id
    id: number.int

    qty: number.int

    code?: number
}
