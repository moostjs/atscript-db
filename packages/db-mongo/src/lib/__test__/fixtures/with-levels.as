// `$with` sub-queries: nested levels, exclusions, sealed objects, collation.
@db.table 'wl_authors'
@db.depth.limit 3
export interface WlAuthor {
    @meta.id
    id: number

    @db.column 'full_name'
    name: string

    address?: {
        city?: string
        street?: string
    }

    @db.json
    profile?: { site?: string }

    @db.encrypted
    card?: {
        number: string
        until?: string
    }

    @db.rel.FK 'mentor'
    mentorId?: WlAuthor.id

    @db.rel.to 'mentor'
    mentor?: WlAuthor

    @db.rel.from 'author'
    books?: WlBook[]

    @db.rel.from
    pets?: WlPet[]
}

@db.table 'wl_books'
export interface WlBook {
    @meta.id
    id: string

    title: string

    @db.rel.FK 'author'
    @db.column 'author_id'
    authorId: WlAuthor.id

    @db.rel.to 'author'
    author?: WlAuthor

    @db.rel.FK 'editor'
    editorId?: WlAuthor.id

    @db.rel.to 'editor'
    editor?: WlAuthor

    @db.rel.via WlBookTag
    tags?: WlTag[]
}

@db.table 'wl_tags'
export interface WlTag {
    @meta.id
    code: string

    @db.column.collate 'nocase'
    label: string

    kind?: string

    @db.rel.via WlBookTag
    @db.rel.filter `WlBookTag.note = 'main'`
    mainBooks?: WlBook[]
}

@db.table 'wl_book_tags'
export interface WlBookTag {
    @meta.id
    id: number

    @db.rel.FK
    bookId: WlBook.id

    @db.rel.FK
    tagCode: WlTag.code

    @db.column.collate 'nocase'
    note?: string
}

// Without a key: its relations are loaded by the generic loader.
@db.table 'wl_pets'
export interface WlPet {
    name: string

    @db.rel.FK
    ownerId?: WlAuthor.id

    @db.rel.to
    owner?: WlAuthor
}

// Values that hold more than their declared fields.
@db.table 'wl_open'
export interface WlOpen {
    @meta.id
    id: number

    either?: string | { z?: string }

    outer?: {
        inner?: {
            x?: string
            [*]: string
        }
        c?: string
    }

    items?: {
        p?: string
        q?: string
    }[]
}
