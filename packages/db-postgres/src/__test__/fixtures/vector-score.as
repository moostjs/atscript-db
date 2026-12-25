// Fixture for vector-score.spec.ts and vector-score.live.spec.ts (since 0.1.183):
// `$score` on every vector row, one table per similarity metric.

@db.table 'vs_cos'
export interface VsCos {
    @meta.id
    id: string

    title: string

    @db.search.vector 2, "cosine"
    embedding: number[]
}

@db.table 'vs_l2'
export interface VsL2 {
    @meta.id
    id: string

    title: string

    @db.search.vector 2, "euclidean"
    embedding: number[]
}

@db.table 'vs_dot'
export interface VsDot {
    @meta.id
    id: string

    title: string

    @db.search.vector 2, "dotProduct"
    embedding: number[]
}

@db.table 'vs_schema'
export interface VsSchema {
    @meta.id
    id: string

    title: string

    @db.search.vector 2, "euclidean"
    @db.search.vector.threshold 0.3
    embedding: number[]
}

// A row may hold no vector: it has no distance and is never returned.
@db.table 'vs_opt'
export interface VsOpt {
    @meta.id
    id: string

    title: string

    @db.search.vector 2, "euclidean"
    embedding?: number[]
}

// Vectors stored under another name than their path: a renamed column, and a
// nested field (column `info__embedding`).
@db.table 'vs_named'
export interface VsNamed {
    @meta.id
    id: string

    title: string

    @db.column 'about_vector'
    @db.search.vector 2, "cosine", "about"
    about?: number[]

    info: {
        @db.search.vector 2, "euclidean"
        embedding?: number[]
    }
}

@db.table 'vs_plain'
export interface VsPlain {
    @meta.id
    id: string

    title: string
}

// Longer than pgvector's HNSW index takes (common models make 3,072 numbers).
@db.table 'vs_long'
export interface VsLong {
    @meta.id
    id: string

    @db.search.vector 3072, "cosine"
    embedding: number[]
}
