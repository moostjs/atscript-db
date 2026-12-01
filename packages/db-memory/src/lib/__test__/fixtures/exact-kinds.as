// Exact kinds — `decimal` and `long` on the memory adapter (exact-kinds.spec.ts). Since 0.1.209.

@db.table 'mek_items'
export interface MekItem {
    @meta.id
    @db.default.increment
    id: long

    big?: long

    price?: decimal

    score?: number

    grp?: string

    parts?: {
        amount?: decimal
    }
}

@db.table 'mek_codes'
export interface MekCode {
    @meta.id
    id: number

    @db.index.unique 'mek_codes_rate'
    rate: decimal
}
