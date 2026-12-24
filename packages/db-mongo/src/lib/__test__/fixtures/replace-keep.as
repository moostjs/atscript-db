// The `keep` option of a replace (replace-keep.spec.ts).

@db.table 'rk_owners'
export interface RkOwner {
    @meta.id
    id: number.int

    name: string
}

@db.table 'rk_docs'
export interface RkDoc {
    @meta.id
    id: number.int

    // Required, no default.
    code: string

    title?: string

    @db.default 'std'
    level: string

    @db.column 'memo'
    note?: string

    info?: {
        a?: string
        b?: string
        deep?: {
            x?: string
            y?: string
        }
    }

    strict?: {
        a: string
        b?: string
    }

    @db.default '{"a":"da","b":"db"}'
    def?: {
        a?: string
        b?: string
    }

    req: {
        a?: string
        b: string
    }

    @db.json
    payload?: {
        a?: string
        b?: string
    }

    items?: {
        n: string
        q?: string
    }[]

    @db.encrypted
    secret?: string

    @db.writeOnly
    pin?: string

    @db.writable.create
    origin?: string

    @db.writable.create
    made?: {
        x?: string
        y?: string
    }

    @db.rel.FK
    ownerId: RkOwner.id

    @db.rel.to
    owner?: RkOwner

    updatedAt?: number.timestamp.updated

    @db.onUpdate.inc
    revs: number.int

    @db.column.version
    version: number
}
