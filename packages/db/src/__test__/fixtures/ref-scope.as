@db.table 'ref_sources'
@db.table.preferredId.uniqueIndex 'by_code'
export interface RefSource {
    @meta.id
    _id: string

    @meta.label 'Code'
    @db.index.unique 'by_code'
    code: number.int

    currency: string

    @db.amount.currency.ref 'currency'
    total: decimal

    @db.unit 'kg'
    weight: decimal
}

export interface RefDict {
    code: RefSource.code
}

@db.table 'ref_onehops'
export interface RefOneHop {
    @meta.id
    _id: string

    @db.rel.FK
    code: RefSource.code

    total: RefSource.total

    weight: RefSource.weight
}

@db.table 'ref_twohops'
export interface RefTwoHop {
    @meta.id
    _id: string

    @db.index.unique 'by_local'
    code: RefDict.code
}

@db.table 'ref_union_sources'
export interface RefUnionSource {
    @meta.id
    _id: string

    region: 'north' | 'south'

    note: string | null

    tags: string[]
}

@db.table 'ref_unions'
export interface RefUnion {
    @meta.id
    _id: string

    region: RefUnionSource.region

    note?: RefUnionSource.note

    tags: RefUnionSource.tags

    own: 'a' | 'b'

    nullable: RefUnionSource._id | null
}
