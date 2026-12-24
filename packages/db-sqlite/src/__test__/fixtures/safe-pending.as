// One table, `sp_items`, as its model loses the field `legacy` (safe-pending-cases.ts)

@db.table 'sp_refs'
export interface SpRef {
    @meta.id
    id: number.int
}

@db.table 'sp_items'
export interface SpItem {
    @meta.id
    id: number.int
    @db.index.unique
    code: string
    qty: number.int
    legacy: string
    @db.rel.FK
    refId?: SpRef.id
}

@db.table 'sp_items'
export interface SpNoCode {
    @meta.id
    id: number.int
    qty: number.int
    legacy: string
    @db.rel.FK
    refId?: SpRef.id
}

@db.table 'sp_items'
export interface SpLess {
    @meta.id
    id: number.int
    @db.index.unique
    code: string
    qty: number.int
    @db.rel.FK
    refId?: SpRef.id
}

// … and its foreign key changes
@db.table 'sp_items'
export interface SpLessFk {
    @meta.id
    id: number.int
    @db.index.unique
    code: string
    qty: number.int
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    refId?: SpRef.id
}

// … and a type changes by a rebuild
@db.table 'sp_items'
@db.sync.method 'recreate'
export interface SpLessRetyped {
    @meta.id
    id: number.int
    @db.index.unique
    code: string
    qty: string
    @db.rel.FK
    refId?: SpRef.id
}

// … and the table is renamed
@db.table 'sp_goods'
@db.table.renamed 'sp_items'
export interface SpLessMoved {
    @meta.id
    id: number.int
    @db.index.unique
    code: string
    qty: number.int
    @db.rel.FK
    refId?: SpRef.id
}

// … and it changes a type by a rebuild at the same time
@db.table 'sp_goods'
@db.table.renamed 'sp_items'
@db.sync.method 'recreate'
export interface SpLessMovedRetyped {
    @meta.id
    id: number.int
    @db.index.unique
    code: string
    qty: string
    @db.rel.FK
    refId?: SpRef.id
}
