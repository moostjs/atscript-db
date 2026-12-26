// A table with an owner that is searched by text, by vector and by place.
@db.table 'ow_docs'
@db.table.ownedBy 'tenantId'
export interface OwDoc {
    @meta.id
    id: string

    @db.search.filter 'emb'
    @db.column 'tenant'
    tenantId: string

    @db.index.fulltext 'ft'
    title: string

    @db.search.vector 3, "cosine", "emb"
    embedding: number[]

    @db.index.geo
    place: db.geoPoint
}
