// Fixture for patch-strategy-json.spec.ts: a merge-strategy object behind a
// navigation property belongs to the related table.

@db.table 'mn_authors'
export interface MnAuthor {
    @meta.id
    id: number

    @db.patch.strategy 'merge'
    prefs: {
        theme: string
    }
}

@db.table 'mn_posts'
export interface MnPost {
    @meta.id
    id: number

    @db.rel.FK
    authorId: MnAuthor.id

    @db.rel.to
    author?: MnAuthor
}
