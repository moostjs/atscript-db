@db.table 'ao_accounts'
@db.depth.limit 3
export interface AoAccount {
    @meta.id
    id: number.int
    name: string
    @db.rel.from
    entries?: AoEntry[]
    @db.rel.via AoLink
    tags?: AoTag[]
}

@db.table 'ao_entries'
@db.table.appendOnly
@db.depth.limit 2
export interface AoEntry {
    @meta.id
    id: number.int
    @db.index.unique
    code: string
    @db.rel.FK
    @db.rel.onDelete 'restrict'
    accountId: AoAccount.id
    amount: number
    note?: string
    @db.default "open"
    state: string
    @db.rel.to
    account?: AoAccount
    @db.rel.from
    lines?: AoLine[]
}

@db.table 'ao_lines'
export interface AoLine {
    @meta.id
    id: number.int
    text: string
    @db.rel.FK
    @db.rel.onDelete 'restrict'
    entryId: AoEntry.id
    @db.rel.to
    entry?: AoEntry
}

@db.table 'ao_tags'
export interface AoTag {
    @meta.id
    id: number.int
    name: string
}

// A junction whose links are never taken away
@db.table 'ao_links'
@db.table.appendOnly
export interface AoLink {
    @meta.id
    @db.default.uuid
    id: string
    @db.rel.FK
    accountId: AoAccount.id
    @db.rel.FK
    tagId: AoTag.id
}
