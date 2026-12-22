// Fixture for with-checks.spec.ts: a TO relation that may be empty, a FROM and
// a VIA relation.

@db.table 'wc_authors'
export interface WcAuthor {
    @meta.id
    id: number.int

    name: string

    @db.json
    prefs?: {
        dark: boolean
    }

    @db.rel.FK
    mentorId?: WcAuthor.id

    @db.rel.to
    mentor?: WcAuthor

    @db.rel.from
    books: WcBook[]
}

@db.table 'wc_books'
export interface WcBook {
    @meta.id
    id: number.int

    stock: number.int

    title?: string

    @db.rel.FK
    authorId: WcAuthor.id

    @db.rel.to
    author?: WcAuthor

    @db.rel.via WcLink
    tags: WcTag[]
}

@db.table 'wc_tags'
export interface WcTag {
    @meta.id
    id: number.int

    label: string
}

@db.table 'wc_links'
export interface WcLink {
    @meta.id
    id: number.int

    @db.rel.FK
    bookId: WcBook.id

    @db.rel.FK
    tagId: WcTag.id
}
