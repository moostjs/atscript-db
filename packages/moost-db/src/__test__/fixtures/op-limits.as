// A field with limits, in a table and in a view that can be written (op-limits.spec.ts).

@db.table 'ol_items'
export interface OlItem {
    @meta.id
    id: number.int

    @expect.max 40
    hours: number.int

    @db.column.version
    version: number.int
}

@db.view 'ol_rows'
@db.view.for OlItem
@db.view.writable
export interface OlRow extends OlItem {
    @db.compute `id * 2`
    doubled: number
}

// A number that is not for the eyes of the caller (hidden by the controller,
// or write-only), here and in a nested row

@db.table 'ol_safes'
@db.depth.limit 2
export interface OlSafe {
    @meta.id
    id: number.int

    @db.writeOnly
    @expect.max 9999
    pin: number.int

    @expect.max 9999
    margin: number.int

    // no limit: an operator tells nothing
    @db.writeOnly
    tries: number.int

    @db.rel.from
    drawers: OlDrawer[]
}

@db.table 'ol_drawers'
export interface OlDrawer {
    @meta.id
    id: number.int

    @db.rel.FK
    safeId: OlSafe.id

    @db.writeOnly
    @expect.max 9999
    code: number.int
}
