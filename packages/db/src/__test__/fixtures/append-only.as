@db.table 'ao_accounts'
export interface AoAccount {
    @meta.id
    id: number
}

@db.table 'ao_entries'
@db.table.appendOnly
export interface AoEntry {
    @meta.id
    id: number
    @db.rel.FK
    @db.rel.onDelete 'restrict'
    accountId: AoAccount.id
}

@db.table 'ao_entry_copies'
export interface AoEntryCopy extends AoEntry {}

// Marked append-only by the spec: the compiler refuses the pair
@db.table 'ao_cascaded'
export interface AoCascaded {
    @meta.id
    id: number
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    accountId: AoAccount.id
}

@db.table 'ao_dropped'
@db.sync.method 'drop'
export interface AoDropped {
    @meta.id
    id: number
}

@db.table 'ao_series'
export interface AoSeries {
    at: number.timestamp
}
