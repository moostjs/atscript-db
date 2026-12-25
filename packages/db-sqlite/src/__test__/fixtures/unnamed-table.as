// Fixture for unnamed-table.spec.ts: `@db.table` without a name takes the type's.
@db.table
export interface UnnamedUser {
    @meta.id
    id: number

    @db.column.collate 'unicode'
    name: string

    @db.rel.from
    posts?: UnnamedPost[]
}

@db.table
export interface UnnamedPost {
    @meta.id
    id: number

    @db.rel.FK
    userId: UnnamedUser.id
}
