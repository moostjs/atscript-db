// A sync that fails half-way, then a model that goes back or on.
@db.table 'us_items'
export interface UsOld {
    @meta.id
    id: number
    code: string
    note?: string
}

@db.table 'us_items'
export interface UsNew {
    @meta.id
    id: number
    @db.index.unique 'us_sku_idx'
    @db.column.renamed 'code'
    sku: string
    note?: string
    extra?: string
}

// Fix forward: another name, no unique index.
@db.table 'us_items'
export interface UsThird {
    @meta.id
    id: number
    @db.column.renamed 'code'
    article: string
    note?: string
}

// Keeps `sku` and declares a new `code` of its own.
@db.table 'us_items'
export interface UsBoth {
    @meta.id
    id: number
    @db.column.renamed 'code'
    sku: string
    code?: string
    note?: string
}

@db.table 'us_goods'
@db.table.renamed 'us_items'
export interface UsMoved {
    @meta.id
    id: number
    @db.index.unique 'us_sku_idx'
    @db.column.renamed 'code'
    sku: string
    note?: string
}

@db.table 'us_others'
export interface UsOther {
    @meta.id
    id: number
    name: string
}

// Two more names, both refused by the same rows.
@db.table 'us_items'
export interface UsFourth {
    @meta.id
    id: number
    @db.index.unique 'us_ean_idx'
    @db.column.renamed 'code'
    ean: string
    note?: string
}

@db.table 'us_things'
@db.table.renamed 'us_items'
export interface UsMovedOn {
    @meta.id
    id: number
    @db.index.unique 'us_ean_idx'
    @db.column.renamed 'code'
    ean: string
    note?: string
}

// A unique required field under a new name.
@db.table 'us_items'
export interface UsUniqueOld {
    @meta.id
    id: number
    @db.index.unique 'us_sku_idx'
    code: string
}

@db.table 'us_items'
export interface UsUniqueNew {
    @meta.id
    id: number
    @db.index.unique 'us_sku_idx'
    @db.column.renamed 'code'
    sku: string
}

@db.table 'us_items'
export interface UsUniqueThird {
    @meta.id
    id: number
    @db.index.unique 'us_sku_idx'
    @db.column.renamed 'code'
    article: string
}

// An object under a new name.
@db.table 'us_people'
export interface UsPersonOld {
    @meta.id
    id: number
    address: {
        city: string
    }
}

@db.table 'us_people'
export interface UsPersonNew {
    @meta.id
    id: number
    @db.column.renamed 'address'
    addr: {
        city: string
    }
}

@db.table 'us_people'
export interface UsPersonThird {
    @meta.id
    id: number
    @db.column.renamed 'address'
    location: {
        city: string
    }
}

@db.table 'us_peers'
export interface UsPeer {
    @meta.id
    id: number
    name: string
}

@db.table 'us_peers'
export interface UsPeerUnique {
    @meta.id
    id: number
    @db.index.unique 'us_name_idx'
    name: string
}
