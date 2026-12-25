// schema-sync.live.spec.ts: one populated table changed column by column —
// a unique, foreign-key-referenced text column retyped, a default changed, a
// float turned into text, a rename, a drop, a column becoming required, two
// added ones — with an inbound foreign key on the retyped column.

@db.table 'ss_parents'
export interface SsParentV1 {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'ss_code_uq'
    code: string

    @db.default 'x'
    label: string

    score?: number

    old?: string

    gone?: string

    flag?: boolean
}

@db.table 'ss_children'
export interface SsChildV1 {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    parentCode?: SsParentV1.code
}

@db.table 'ss_parents'
export interface SsParentV2 {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'ss_code_uq'
    @expect.maxLength 100
    code: string

    @db.default 'y'
    label: string

    score?: string

    @db.column.renamed 'old'
    fresh?: string

    flag: boolean

    added: number

    @db.default 'n'
    note?: string
}

@db.table 'ss_children'
export interface SsChildV2 {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    parentCode?: SsParentV2.code
}

// The table renamed: its PK_ / DF_ / FK_ constraints follow.
@db.table 'ss_mothers'
@db.table.renamed 'ss_parents'
export interface SsParentV3 {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'ss_code_uq'
    @expect.maxLength 100
    code: string

    @db.default 'y'
    label: string

    score?: string

    fresh?: string

    flag: boolean

    added: number

    @db.default 'n'
    note?: string
}

@db.table 'ss_children'
export interface SsChildV3 {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    parentCode?: SsParentV3.code
}

// An IDENTITY removed from a primary key an inbound foreign key references:
// no ALTER can, so the column is rebuilt through a scratch column.
@db.table 'ir_items'
export interface IrItemV1 {
    @meta.id
    @db.default.increment
    id: number.int.int64

    name?: string
}

@db.table 'ir_refs'
export interface IrRefV1 {
    @meta.id
    id: number.int

    @db.rel.FK
    itemId?: IrItemV1.id
}

@db.table 'ir_items'
export interface IrItemV2 {
    @meta.id
    id: number.int.int64

    name?: string
}

@db.table 'ir_refs'
export interface IrRefV2 {
    @meta.id
    id: number.int

    @db.rel.FK
    itemId?: IrItemV2.id
}
