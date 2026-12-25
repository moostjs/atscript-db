// One table whose code compares in another way in each version.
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
