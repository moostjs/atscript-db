// trigger-writes.live.spec.ts: an identity table under triggers added by hand,
// with and without SET NOCOUNT ON.

@db.table 'tw_items'
export interface TwItem {
    @meta.id
    @db.default.increment
    id: number.int

    qty: number.int

    @db.column.version
    version: number.int

    note?: string
}
