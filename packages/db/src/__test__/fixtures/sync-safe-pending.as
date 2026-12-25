// Fixtures for safe-mode pending work: a nullable → required change on an
// otherwise unchanged table. The same physical name appears in two versions
// so one DbSpace can sync the "before" model and then the "after" model.

@db.table 'sp_notes'
export interface SpNoteV1 {
    @meta.id
    @db.default.increment
    id: number

    body?: string
}

// `body` becomes required → nullable change (DDL on adapters that enforce it)
@db.table 'sp_notes'
export interface SpNoteV2 {
    @meta.id
    @db.default.increment
    id: number

    body: string
}

// `body` becomes required and a field is added: the field is added in safe
// mode too, the nullable change waits
@db.table 'sp_notes'
export interface SpNoteV3 {
    @meta.id
    @db.default.increment
    id: number

    body: string

    extra?: string
}

@db.table 'sp_shelves'
export interface SpShelf {
    @meta.id
    id: number
}

@db.table 'sp_books'
export interface SpBookV1 {
    @meta.id
    id: number

    shelfId?: number
}

@db.table 'sp_books'
export interface SpBookV2 {
    @meta.id
    id: number

    @db.rel.FK
    shelfId?: SpShelf.id
}

@db.table 'sp_books'
export interface SpBookV3 {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    shelfId?: SpShelf.id
}
