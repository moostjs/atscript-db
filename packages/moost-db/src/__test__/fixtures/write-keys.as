// Fixture for write-keys.spec.ts: optional unique fields, an array inside a
// @db.json field, and a row whose every column may be left out.

@db.table 'wk_items'
export interface WkItem {
    @meta.id
    @db.default.increment
    id: number.int

    @db.index.unique 'code'
    code?: string

    @db.index.unique 'rank'
    rank?: number.int

    @db.index.unique 'pair'
    left?: string

    @db.index.unique 'pair'
    right?: string

    name?: string

    @db.json
    settings?: {
        sizes: number[]
        deep: {
            tags: string[]
        }
    }
}

@db.table 'wk_parents'
@db.depth.limit 2
export interface WkParent {
    @meta.id
    id: number.int

    name?: string

    @db.rel.from
    loose: WkLoose[]

    @db.rel.from
    kids: WkKid[]
}

@db.table 'wk_loose'
export interface WkLoose {
    @db.index.unique 'code'
    code: string

    @db.rel.FK
    parentId: WkParent.id

    @db.rel.to
    parent?: WkParent
}

@db.table 'wk_kids'
export interface WkKid {
    @meta.id
    id: number.int

    @db.index.unique 'code'
    code: string

    @db.rel.FK
    parentId: WkParent.id

    @db.rel.to
    parent?: WkParent
}
