@db.table 'vs_docs'
export interface VsDoc {
    @meta.id
    id: number

    @db.search.vector 3, "euclidean", "main"
    @db.column 'emb'
    embedding: db.vector

    @db.search.vector 2
    small: db.vector

    @db.search.filter "main"
    @db.column 'tenant_id'
    tenant: string

    @db.search.filter "main"
    @db.search.filter "small"
    lang: string
}

@db.table 'vs_plain'
export interface VsPlain {
    @meta.id
    id: number
}
