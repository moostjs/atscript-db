// `@db.ignore` at every place a write can name it.
@db.table 'ig_things'
export interface IgThing {
    @meta.id
    id: number
    name?: string
    @db.ignore
    flat?: string
    @db.ignore
    hits?: number

    @db.patch.strategy 'merge'
    merged?: {
        a?: string
        @db.ignore
        x?: string
        @db.ignore
        n?: number
    }

    replaced?: {
        a?: string
        b?: string
        @db.ignore
        x?: string
    }

    @db.json
    json?: {
        a?: string
        @db.ignore
        x?: string
    }

    items?: {
        @expect.array.key
        key: string
        a?: string
        @db.ignore
        x?: string
    }[]
}

@db.table 'ig_accounts'
export interface IgAccount {
    @meta.id
    id: number
    name?: string
    @db.ignore
    flat?: string
    creds?: {
        @db.writeOnly
        key?: string
    }
    smtp?: {
        host: string
        port?: number
        @db.writeOnly
        password?: string
    }
    @db.onUpdate.inc
    changes: number.int
    @db.column.version
    version: number.int
}
