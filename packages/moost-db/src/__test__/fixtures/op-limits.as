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
