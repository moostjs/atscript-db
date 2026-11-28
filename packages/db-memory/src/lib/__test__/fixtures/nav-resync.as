// Fixture for nav-resync.spec.ts: document-storage tables with navigation
// properties, and a mirror of the schema-sync control table (same table name,
// so the test reads and rewrites the stored snapshots).

@db.table 'nr_authors'
export interface NrAuthor {
    @meta.id
    id: number

    name: string

    @db.rel.from
    posts?: NrPost[]
}

@db.table 'nr_posts'
export interface NrPost {
    @meta.id
    id: number

    title: string

    @db.rel.FK
    authorId: NrAuthor.id

    @db.rel.to
    author?: NrAuthor
}

@db.table '__atscript_control'
export interface NrControl {
    @meta.id
    _id: string

    value?: string

    lockedBy?: string

    lockedAt?: number

    expiresAt?: number
}
