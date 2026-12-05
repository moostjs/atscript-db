// Single-row writes by an exact primary key and through the `rowid` subquery
// (one-row-writes.spec.ts).
@db.table 'ow_single'
export interface OwSingle {
    @meta.id
    id: number

    name: string

    @db.column.version
    version: number.int
}

@db.table 'ow_pair'
export interface OwPair {
    @meta.id
    a: number

    @meta.id
    @db.column 'b_key'
    b: string

    label: string
}

@db.table 'ow_nocase'
export interface OwNocase {
    @meta.id
    @db.column.collate 'nocase'
    code: string

    label: string
}
