// Fixture for json-geo.live.spec.ts: JSON columns and points through every kind of schema change.
@db.table 'jg_places'
export interface JgPlace {
    @meta.id
    id: number.int

    name: string

    tags: string[]

    @db.json
    spot?: number[]
}

// `tags` renamed, a list added, `spot` a point
@db.table 'jg_places'
export interface JgPlaceMoved {
    @meta.id
    id: number.int

    name: string

    @db.column.renamed 'tags'
    labels: string[]

    notes: string[]

    @db.index.geo
    spot?: db.geoPoint
}

// a type change that rebuilds the table
@db.table 'jg_places'
@db.sync.method 'recreate'
export interface JgPlaceRebuilt {
    @meta.id
    id: number.int

    name: number.int

    @db.column.renamed 'tags'
    labels: string[]

    notes: string[]

    @db.index.geo
    spot?: db.geoPoint
}

@db.table 'jg_vectors'
export interface JgVector {
    @meta.id
    id: number.int

    @db.search.vector 2, "cosine"
    embedding: number[]
}
