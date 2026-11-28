// Fixture for nested-to-array-ops.spec.ts: array operators in the data of a
// `@db.rel.to` relation patch the related row (since 0.1.198 the related
// table's paths are read in its own flat map).

@db.table 'nta_authors'
export interface NtaAuthor {
    @meta.id
    id: number

    name: string

    tags: string[]

    @db.patch.strategy 'merge'
    links: {
        @expect.array.key
        url: string
        label: string
        note?: string
    }[]

    @db.json
    settings?: {
        theme: string
    }
}

@db.table 'nta_posts'
export interface NtaPost {
    @meta.id
    id: number

    title: string

    @db.rel.FK
    authorId: NtaAuthor.id

    @db.rel.to
    author?: NtaAuthor
}
