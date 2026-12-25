@db.table 'ao_accounts'
@db.depth.limit 1
export interface AoAccount {
    @meta.id
    id: number
    name: string
    @db.rel.from
    entries?: AoEntry[]
}

@db.table 'ao_entries'
@db.table.appendOnly
export interface AoEntry {
    @meta.id
    id: number
    @db.rel.FK
    @db.rel.onDelete 'restrict'
    accountId: AoAccount.id
    amount: number
    @db.rel.to
    account?: AoAccount
}

@db.view 'ao_entry_rows'
@db.view.for AoEntry
@db.view.joins AoAccount, `AoAccount.id = AoEntry.accountId`, 'left'
@db.view.writable
export interface AoEntryRow extends AoEntry {
    accountName?: AoAccount.name
}
