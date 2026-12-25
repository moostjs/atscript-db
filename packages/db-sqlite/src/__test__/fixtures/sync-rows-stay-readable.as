// Fixture for sync-rows-stay-readable.spec.ts: one table in several versions.
@db.table 'sr_items'
export interface SrBase {
    @meta.id
    id: number

    v: string

    amount: number
}

@db.table 'sr_items'
export interface SrSecret {
    @meta.id
    id: number

    v: string

    amount: number

    @db.writeOnly
    secret?: string

    contact?: {
        city: string

        @db.writeOnly
        pin?: string
    }
}

@db.table 'sr_items'
export interface SrContact {
    @meta.id
    id: number

    v: string

    amount: number

    contact?: { city: string }
}

@db.table 'sr_items'
export interface SrGrown {
    @meta.id
    id: number

    v: string

    amount: number

    plan: string

    tags: string[]

    @db.json
    prefs: { theme?: string }
}

@db.table 'sr_items'
export interface SrGrownMore {
    @meta.id
    id: number

    v: string

    amount: number

    plan: string

    tags: string[]

    @db.json
    prefs: { theme?: string }

    note?: string
}

@db.table 'sr_items'
export interface SrEncrypted {
    @meta.id
    id: number

    v: string

    amount: number

    @db.encrypted
    token: string
}

@db.table 'sr_items'
@db.sync.method 'recreate'
export interface SrRetyped {
    @meta.id
    id: number

    v: string

    amount: string
}

@db.table 'sr_items'
@db.sync.method 'recreate'
export interface SrNumeric {
    @meta.id
    id: number

    v: number

    amount: number
}
