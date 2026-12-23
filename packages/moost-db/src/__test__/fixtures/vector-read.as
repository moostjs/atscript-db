// Fixture for vector-read.spec.ts (since 0.1.178): a SQLite vector read over HTTP.

@db.table 'vr_docs'
export interface VrDoc {
    @meta.id
    id: number

    title: string

    @db.search.vector 3, "cosine"
    embedding?: number[]
}

// Vectors stored under another name than their path: a renamed column, and a
// nested field (column `info__embedding`).
@db.table 'vr_named'
export interface VrNamed {
    @meta.id
    id: number

    @db.column 'about_vector'
    @db.search.vector 3, "cosine", "about"
    about?: number[]

    info: {
        @db.search.vector 3, "cosine", "nested"
        embedding?: number[]
    }
}

@db.table 'vr_plain'
export interface VrPlain {
    @meta.id
    id: number

    title: string
}
