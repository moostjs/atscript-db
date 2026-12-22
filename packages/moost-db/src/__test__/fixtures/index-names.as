// No `@db.writeOnly` field: the reads of an ordinary table.
@db.table 'index_name_docs'
export interface IndexNameDoc {
    @meta.id
    id: number

    @db.index.fulltext 'title_idx'
    title: string
}
