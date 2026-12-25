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
export interface SrList {
    @meta.id
    id: number

    v: string[]

    amount: number
}

@db.table 'sr_items'
@db.sync.method 'recreate'
export interface SrRenamed {
    @meta.id
    id: number

    v: string

    @db.column.renamed 'amount'
    total: string

    note?: string
}

@db.table 'sr_items'
export interface SrOptional {
    @meta.id
    id: number

    v: string

    amount: number

    hint?: string
}

@db.table 'sr_items'
export interface SrRequired {
    @meta.id
    id: number

    v: string

    amount: number

    @db.column.renamed 'hint'
    tip: string
}

@db.table 'sr_items'
export interface SrStamped {
    @meta.id
    id: number

    v: string

    amount: number

    @db.default.now
    at: number.timestamp

    @db.default.uuid
    token: string
}

@db.table 'sr_moved'
@db.table.renamed 'sr_items'
export interface SrMoved {
    @meta.id
    id: number

    v: string

    amount: number
}

@db.table 'sr_items'
@db.sync.method 'recreate'
export interface SrNumeric {
    @meta.id
    id: number

    v: number

    amount: number
}

@db.table 'sr_items'
export interface SrEncryptedOptional {
    @meta.id
    id: number

    v: string

    amount: number

    @db.encrypted
    token?: string
}

// `v` holds a JSON object as text
@db.table 'sr_items'
export interface SrParsed {
    @meta.id
    id: number

    @db.json
    v: { a?: string }

    amount: number
}

@db.table 'sr_items'
export interface SrGrownRenamed {
    @meta.id
    id: number

    v: string

    amount: number

    @db.column.renamed 'plan'
    tier: string

    tags: string[]

    @db.json
    prefs: { theme?: string }
}

@db.table 'sr_texts'
export interface SrTexts {
    @meta.id
    id: number

    @db.index.fulltext 'ft'
    title: string

    @db.index.fulltext 'ft'
    body?: string

    tip?: string
}

@db.table 'sr_pages'
@db.table.renamed 'sr_texts'
export interface SrPages {
    @meta.id
    id: number

    @db.index.fulltext 'ft'
    title: string

    @db.index.fulltext 'ft'
    body?: string

    tip?: string
}

@db.table 'sr_pages'
export interface SrPagesShort {
    @meta.id
    id: number

    @db.index.fulltext 'ft'
    title: string

    tip: string
}

@db.table 'sr_items'
@db.sync.method 'recreate'
export interface SrWhole {
    @meta.id
    id: number

    v: string

    amount: long
}
