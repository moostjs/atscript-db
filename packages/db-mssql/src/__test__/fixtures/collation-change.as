// Fixture for collation-change.live.spec.ts: one table whose code compares in
// another way in each version; keys that foreign keys reference.
@db.table 'cc_vouchers'
export interface CcPlain {
    @meta.id
    id: number

    @db.index.unique 'code'
    code: string

    note?: string
}

@db.table 'cc_vouchers'
export interface CcNocase {
    @meta.id
    id: number

    @db.index.unique 'code'
    @db.column.collate 'nocase'
    code: string

    note?: string
}

@db.table 'cc_vouchers'
export interface CcBinary {
    @meta.id
    id: number

    @db.index.unique 'code'
    @db.column.collate 'binary'
    code: string

    note?: string
}

// The annotation removed: the column keeps the collation it has, also when it
// changes for another reason
@db.table 'cc_vouchers'
export interface CcBare {
    @meta.id
    id: number

    @db.index.unique 'code'
    code: string

    note?: string
}

@db.table 'cc_vouchers'
export interface CcBareWide {
    @meta.id
    id: number

    @db.index.unique 'code'
    @expect.maxLength 30
    code: string

    note?: string
}

// Keys that foreign keys reference
@db.table 'cc_cats'
export interface CcCatPlain {
    @meta.id
    code: string
}

@db.table 'cc_products'
export interface CcProductPlain {
    @meta.id
    id: number

    @db.rel.FK
    @db.default 'Ab'
    catCode: CcCatPlain.code
}

@db.table 'cc_users'
export interface CcUserPlain {
    @meta.id
    id: number

    @db.index.unique 'mail'
    email: string
}

@db.table 'cc_logs'
export interface CcLogPlain {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    mail?: CcUserPlain.email
}

@db.table 'cc_cats'
export interface CcCatBinary {
    @meta.id
    @db.column.collate 'binary'
    code: string
}

@db.table 'cc_products'
export interface CcProductBinary {
    @meta.id
    id: number

    @db.rel.FK
    @db.default 'Ab'
    catCode: CcCatBinary.code
}

@db.table 'cc_users'
export interface CcUserBinary {
    @meta.id
    id: number

    @db.index.unique 'mail'
    @db.column.collate 'binary'
    email: string
}

@db.table 'cc_logs'
export interface CcLogBinary {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    mail?: CcUserBinary.email
}

@db.table 'cc_cats'
export interface CcCatNocase {
    @meta.id
    @db.column.collate 'nocase'
    code: string
}

@db.table 'cc_products'
export interface CcProductNocase {
    @meta.id
    id: number

    @db.rel.FK
    @db.default 'Ab'
    catCode: CcCatNocase.code
}

@db.table 'cc_users'
export interface CcUserNocase {
    @meta.id
    id: number

    @db.index.unique 'mail'
    @db.column.collate 'nocase'
    email: string
}

@db.table 'cc_logs'
export interface CcLogNocase {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    mail?: CcUserNocase.email
}
