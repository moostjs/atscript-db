// Exact kinds — `decimal` and `long` (exact-kinds.spec.ts). Since 0.1.209.

@db.table 'ek_items'
export interface EkItem {
    @meta.id
    @db.default.increment
    id: long

    big: long

    price: decimal

    score: number

    title?: string

    parts: {
        amount: decimal
        count: long
    }

    @db.json
    blob?: {
        amount: decimal
    }

    tags?: decimal[]
}

@db.table 'ek_only'
export interface EkOnly {
    @meta.id
    id: long

    price: decimal
}

@db.table 'ek_defaults'
export interface EkDefaults {
    @meta.id
    id: number

    @db.default '9223372036854775807'
    big: long

    @db.default '12.50'
    price: decimal
}
