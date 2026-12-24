// The `keep` option of a replace (replace-keep.spec.ts).

@db.table 'rk_docs'
export interface RkDoc {
    @meta.id
    id: number.int

    code: string

    title?: string

    @db.default 'std'
    level: string

    @db.column 'memo'
    note?: string

    info?: {
        a?: string
        b?: string
    }

    req: {
        a?: string
        b: string
    }

    @db.rel.FK
    ownerId: RkOwner.id

    @db.onUpdate.inc
    revs: number.int

    @db.column.version
    version: number
}

@db.table 'rk_owners'
export interface RkOwner {
    @meta.id
    id: number.int
}
