@db.table "occ_docs"
export interface OccDoc {
    @meta.id
    id: number

    @db.column.version
    version: number.int

    @db.patch.strategy 'merge'
    rules: {
        mode?: string
        owner?: string
    }
}
