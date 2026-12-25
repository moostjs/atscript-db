// Vector search (vector.spec.ts, vector-score.live.spec.ts): VECTOR(n) on SQL
// Server 2025 / Azure SQL, JSON text on 2022; one table per similarity metric
// (the shared test-kit/vector-score-data.ts rows).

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

// A generated key (multi-row inserts select from VALUES), a decimal read
// exactly next to the vector, and the 1,536 numbers of common models.
@db.table 'vs_wide'
export interface VsWide {
    @meta.id
    @db.default.increment
    id: number

    title: string

    price?: decimal

    @db.search.vector 1536, "cosine"
    embedding?: number[]
}
