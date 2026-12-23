// Fixture for with-client-rules.spec.ts and read-widening.spec.ts: a cyclic
// relation pair, a derived field over a hidden-able source, a nested object,
// a nullable unique key and a composite one.

@db.table 'wc_users'
export interface WcUser {
    @meta.id
    id: number

    name: string

    @db.json
    secret?: {
        level: string
    }

    @db.column.derived
    level?: WcUser.secret.level

    @db.rel.from
    @db.rel.filterable
    posts?: WcPost[]

    @db.rel.from 'reviewer'
    reviews?: WcCell[]
}

@db.table 'wc_posts'
export interface WcPost {
    @meta.id
    id: number

    title: string

    status: string

    active?: boolean

    addr?: {
        city: string
        zip?: string
    }

    @db.index.unique 'wc_code_idx'
    code?: string

    @db.rel.FK
    authorId?: WcUser.id

    @db.rel.to
    @db.rel.filterable
    author?: WcUser
}

@db.table 'wc_cells'
export interface WcCell {
    @meta.id
    row: string

    @meta.id
    col: string

    @db.rel.FK
    postId?: WcPost.id

    @db.rel.to
    post?: WcPost

    @db.rel.FK 'reviewer'
    @db.writeOnly
    reviewerId?: WcUser.id

    @db.rel.to 'reviewer'
    reviewer?: WcUser
}
