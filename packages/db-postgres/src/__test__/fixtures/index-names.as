// Fixture for index-names.spec.ts and the identity-sequence cases of
// postgres-adapter.spec.ts.

@db.table 'users_a'
export interface InUserA {
    @meta.id
    id: number

    @db.index.unique
    email: string

    @db.index.plain 'city', 'desc'
    city?: string

    @db.index.unique 'customer_billing_address_primary_contact_email_uq'
    long?: string
}

@db.table 'users_b'
export interface InUserB {
    @meta.id
    id: number

    @db.index.unique
    email: string
}

@db.table "Order'Items"
@db.schema 'Shop'
export interface InOrderItem {
    @meta.id
    @db.default.increment
    itemId: number

    name: string
}

@db.table 'in_docs'
export interface InDoc {
    @meta.id
    id: number

    @db.index.fulltext 'ft'
    title: string

    @db.search.vector 3, "cosine", "emb"
    embedding?: number[]
}

@db.table 'in_docs'
export interface InDocMetric {
    @meta.id
    id: number

    @db.index.fulltext 'ft'
    title: string

    @db.search.vector 3, "euclidean", "emb"
    embedding?: number[]
}

// users_b with a table that references its unique field, then both renamed

@db.table 'members'
export interface InMember {
    @meta.id
    id: number

    @db.rel.FK
    userEmail?: InUserB.email
}

@db.table 'users_c'
@db.table.renamed 'users_b'
export interface InUserC {
    @meta.id
    id: number

    @db.index.unique
    email: string
}

@db.table 'members'
export interface InMemberC {
    @meta.id
    id: number

    @db.rel.FK
    userEmail?: InUserC.email
}
