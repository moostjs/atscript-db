// Fixture for index-names.spec.ts — tables whose indexes have the same names,
// and versions of one table whose indexes / vector definition change.

@db.table 'users_a'
export interface InUserA {
    @meta.id
    id: number

    @db.index.unique
    email: string

    @db.index.plain
    city?: string
}

@db.table 'users_b'
export interface InUserB {
    @meta.id
    id: number

    @db.index.unique
    email: string

    @db.index.plain
    city?: string

    @db.index.unique 'customer_billing_address_primary_contact_email_uq'
    long?: string
}

@db.table 'users_a'
export interface InUserADesc {
    @meta.id
    id: number

    @db.index.unique
    email: string

    @db.index.plain 'city', 'desc'
    city?: string
}

// `_` is a LIKE wildcard: `in_xaxb` matches `in_x_xb`
@db.table 'in_a_b'
export interface InNoteUnderscore {
    @meta.id
    id: number

    title?: string
}

@db.table 'in_axb'
export interface InNoteLetter {
    @meta.id
    id: number

    @db.index.fulltext
    title?: string
}

@db.table 'in_counters'
export interface InCounter {
    @meta.id
    @db.default.increment 1000
    id: number

    label?: string
}

@db.table 'in_docs'
export interface InDoc {
    @meta.id
    id: string

    title?: string

    @db.search.filter 'emb'
    tenant: number.int

    @db.search.filter 'emb'
    active: boolean

    @db.search.filter 'emb'
    lang: string

    @db.search.vector 3, "cosine", "emb"
    embedding?: number[]
}

@db.table 'in_docs'
export interface InDocMetric {
    @meta.id
    id: string

    title?: string

    @db.search.filter 'emb'
    tenant: number.int

    @db.search.filter 'emb'
    active: boolean

    @db.search.filter 'emb'
    lang: string

    @db.search.vector 3, "euclidean", "emb"
    embedding?: number[]
}

@db.table 'in_docs'
export interface InDocDims {
    @meta.id
    id: string

    title?: string

    @db.search.filter 'emb'
    tenant: number.int

    @db.search.filter 'emb'
    active: boolean

    @db.search.filter 'emb'
    lang: string

    @db.search.vector 4, "cosine", "emb"
    embedding?: number[]
}

@db.table 'in_docs'
export interface InDocUnsafe {
    @meta.id
    id: string

    title?: string

    @db.search.filter 'emb'
    tenant: number.int

    @db.search.filter 'emb'
    active: boolean

    @db.search.filter 'emb'
    lang: string

    @db.search.filter 'emb'
    @db.column 'my zone'
    zone?: string

    @db.search.vector 3, "cosine", "emb"
    embedding?: number[]
}

@db.table 'in_lines'
export interface InLine {
    @meta.id
    orderId: number

    @meta.id
    @db.default.increment 10
    line: number

    label?: string
}
