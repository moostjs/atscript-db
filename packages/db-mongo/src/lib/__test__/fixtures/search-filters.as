// Filters, sort and count beside a search on fields with a `@db.column.collate`:
// they compare like the same read without a search.

@db.table 'sf_makers'
export interface SfMaker {
    @meta.id
    _id: string

    @db.column.collate 'nocase'
    name: string
}

@db.table 'sf_items'
@db.mongo.collection
@db.mongo.search.static 'lucene.standard', 0, 'items'
export interface SfItem {
    @meta.id
    _id: string

    @db.mongo.search.text 'lucene.standard', 'items'
    body: string

    parts: {
        @db.mongo.search.text 'lucene.standard', 'items'
        name: string
    }[]

    spec: {
        @db.mongo.search.text 'lucene.standard', 'items'
        note: string
    }

    @db.column 'colour'
    @db.column.collate 'nocase'
    @db.search.filter 'meaning'
    color?: string

    @db.column.collate 'unicode'
    @db.search.filter 'meaning'
    city: string

    @db.search.filter 'meaning'
    brand: string

    @db.search.filter 'meaning'
    qty: number

    @db.rel.FK
    makerId?: SfMaker._id

    @db.rel.to
    maker?: SfMaker

    @db.search.vector 3, 'cosine', 'meaning'
    @db.search.vector.threshold 0.97
    embedding: number[]

    @db.search.vector 3, 'cosine', 'loose'
    second: number[]
}

@db.table 'sf_notes'
@db.mongo.collection
@db.mongo.search.dynamic 'lucene.standard'
export interface SfNote {
    @meta.id
    _id: string

    body: string

    tags: string[]

    parts: {
        name: string
    }[]
}

// Served by any MongoDB: a classic text index and a 2dsphere index.
@db.table 'sf_places'
@db.mongo.collection
export interface SfPlace {
    @meta.id
    _id: string

    @db.index.fulltext 'places_ft'
    body: string

    @db.index.fulltext 'places_ft'
    @db.index.plain
    code: number.int

    @db.column.collate 'nocase'
    color?: string

    @db.column.collate 'unicode'
    city: string

    @db.rel.FK
    makerId?: SfMaker._id

    @db.rel.to
    maker?: SfMaker

    @db.index.geo
    at: db.geoPoint
}
