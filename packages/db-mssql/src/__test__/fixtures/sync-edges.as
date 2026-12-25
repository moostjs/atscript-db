// Fixture for sync-edges.live.spec.ts.

// a key column's type changes while the key moves
@db.table 'se_keys'
export interface SeKeyV1 {
    @meta.id
    @expect.maxLength 64
    code: string

    @expect.maxLength 64
    @db.index.unique 'se_alt_uq'
    alt: string

    name: string
}

@db.table 'se_keys'
export interface SeKeyV2 {
    @expect.maxLength 32
    code: string

    @meta.id
    @expect.maxLength 64
    alt: string

    name: string
}

// a renamed column under a filtered unique index
@db.table 'se_renames'
export interface SeRenameV1 {
    @meta.id
    @db.default.increment
    id: number

    @expect.maxLength 100
    @db.index.unique 'se_email_uq'
    email?: string
}

@db.table 'se_renames'
export interface SeRenameV2 {
    @meta.id
    @db.default.increment
    id: number

    @expect.maxLength 100
    @db.index.unique 'se_email_uq'
    @db.column.renamed 'email'
    mail?: string
}

// an altered member's index restored with a new member still NVARCHAR(MAX)
@db.table 'se_indexes'
export interface SeIndexV1 {
    @meta.id
    @db.default.increment
    id: number

    @expect.maxLength 50
    @db.index.plain 'se_ab'
    a?: string

    b?: string
}

@db.table 'se_indexes'
export interface SeIndexV2 {
    @meta.id
    @db.default.increment
    id: number

    @expect.maxLength 50
    @db.index.plain 'se_ab'
    a: string

    @db.index.plain 'se_ab'
    b?: string
}

// @db.mssql.type overrides without a size
@db.table 'se_types'
export interface SeType {
    @meta.id
    @db.default.increment
    id: number

    @db.mssql.type 'DATETIME2'
    a?: string

    @db.mssql.type 'DECIMAL'
    b?: string

    @db.mssql.type 'numeric'
    c?: string

    @db.mssql.type 'TIME'
    d?: string

    @db.mssql.type 'DATETIMEOFFSET'
    e?: string

    @db.mssql.type 'VARCHAR'
    f?: string

    @db.mssql.type 'NVARCHAR'
    g?: string

    @db.mssql.type 'CHAR'
    h?: string

    @db.mssql.type 'NCHAR'
    i?: string

    @db.mssql.type 'DECIMAL(5)'
    j?: string

    @db.mssql.type 'DEC'
    k?: string

    @db.mssql.type 'FLOAT(53)'
    l?: number

    @db.mssql.type 'VARBINARY'
    m?: string
}

// a derived column under a hand-made index; its source becomes optional
@db.table 'se_hands'
export interface SeHandV1 {
    @meta.id
    id: number

    @db.json
    payload: {
        customer: {
            id: string
        }
    }

    @db.column.derived
    cid?: SeHandV1.payload.customer.id
}

@db.table 'se_hands'
export interface SeHandV2 {
    @meta.id
    id: number

    @db.json
    payload?: {
        customer: {
            id: string
        }
    }

    @db.column.derived
    cid?: SeHandV2.payload.customer.id
}

// a long column name rebuilt through the scratch column (float -> text)
@db.table 'se_longs'
export interface SeLongV1 {
    @meta.id
    @db.default.increment
    id: number

    @db.column 'c23456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123'
    v?: number
}

@db.table 'se_longs'
export interface SeLongV2 {
    @meta.id
    @db.default.increment
    id: number

    @db.column 'c23456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123'
    v?: string
}

// an index's sort order changes
@db.table 'se_sorts'
export interface SeSortV1 {
    @meta.id
    @db.default.increment
    id: number

    @db.index.plain 'se_rank'
    rank?: number.int
}

@db.table 'se_sorts'
export interface SeSortV2 {
    @meta.id
    @db.default.increment
    id: number

    @db.index.plain 'se_rank', 'desc'
    rank?: number.int
}

// a derived field becomes a stored one in a rebuilt table
@db.table 'se_derived'
@db.sync.method 'recreate'
export interface SeDerivedV1 {
    @meta.id
    id: number

    @db.json
    payload: {
        customer: {
            id: string
        }
    }

    @db.column.derived
    cid?: SeDerivedV1.payload.customer.id

    x?: number
}

@db.table 'se_derived'
@db.sync.method 'recreate'
export interface SeDerivedV2 {
    @meta.id
    id: number

    @db.json
    payload: {
        customer: {
            id: string
        }
    }

    cid?: string

    x?: string
}
