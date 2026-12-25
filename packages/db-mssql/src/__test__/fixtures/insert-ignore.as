// Conflict-ignoring insert (insert-ignore.spec.ts, insert-ignore.live.spec.ts,
// insert-ignore-locking.live.spec.ts): MySQL's tables, plus a composite key
// and a table whose rows can have no column at all (DEFAULT VALUES).

@db.table 'ig_items'
export interface IgItem {
    @meta.id
    id: number.int

    @db.index.unique 'sku_idx'
    sku: string

    @db.index.unique 'pair_idx'
    pairA?: string

    @db.index.unique 'pair_idx'
    pairB?: string

    qty: number.int
}

@db.table 'ig_auto'
export interface IgAuto {
    @meta.id
    @db.default.increment
    id: number.int

    @db.index.unique 'auto_sku_idx'
    sku: string

    label: string
}

@db.table 'ig_notes'
export interface IgNote {
    @meta.id
    id: number.int

    @db.rel.FK
    itemId: IgItem.id

    @db.rel.to
    item?: IgItem

    text: string
}

@db.table 'ig_prices'
export interface IgPrice {
    @meta.id
    @db.default.increment
    id: number.int

    @db.index.unique 'price_idx'
    @db.column.precision 10, 2
    price: decimal
}

@db.table 'ig_renamed'
export interface IgRenamed {
    @meta.id
    @db.default.increment
    @db.column 'item_id'
    id: number.int

    label: string
}

// A composite primary key and a unique field (as-test 165.11's `ir_pairs`)
@db.table 'ig_pairs'
export interface IgPair {
    @meta.id
    left: number.int

    @meta.id
    right: string

    @db.index.unique 'pair_code_idx'
    code?: number.int

    label: string
}

// Every column is filled by the server: a row may carry none
// (`INSERT … DEFAULT VALUES`), and a unique one can still collide
@db.table 'ig_defaults'
export interface IgDefault {
    @meta.id
    @db.default.increment
    id: number.int

    @db.index.unique 'defaults_at_idx'
    @db.default.now
    at?: number.timestamp
}

// An identity and optional columns only: a row may carry none. The live
// spec adds a plain unique index their NULLs collide on (the model's are
// filtered: NULLs never collide there)
@db.table 'ig_wide'
export interface IgWide {
    @meta.id
    @db.default.increment
    id: number.int

    code?: number.int
}
