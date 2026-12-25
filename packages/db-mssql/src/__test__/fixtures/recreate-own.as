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
