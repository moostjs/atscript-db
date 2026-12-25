// The SQL Server adapter's own tables: identities and explicit ids, defaults,
// unique keys that may be empty, foreign keys, a schema.

@db.table 'ms_categories'
export interface MsCategory {
    @meta.id
    id: number.int

    name: string

    @db.rel.from
    @db.rel.filterable
    items?: MsItem[]
}

@db.table 'ms_items'
export interface MsItem {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'ms_items_sku'
    sku: string

    title?: string

    @db.column.precision 10, 2
    price?: decimal

    @db.default true
    active: boolean

    @db.default.now
    createdAt?: number.timestamp

    @db.column.collate 'binary'
    @db.index.unique 'ms_items_code'
    code?: string

    @db.index.plain 'ms_items_rank'
    rank?: number.int

    @db.rel.FK
    categoryId?: MsCategory.id

    @db.rel.to
    @db.rel.filterable
    category?: MsCategory
}

// A composite key whose second part is the identity
@db.table 'ms_seq'
export interface MsSeq {
    @meta.id
    tenant: string

    @meta.id
    @db.default.increment 100
    seq: number

    label: string
}

// A text key, no identity
@db.table 'ms_codes'
export interface MsCode {
    @meta.id
    code: string

    @expect.maxLength 40
    label: string

    @db.default 'n/a'
    note?: string
}

// Rows that may name no column at all
@db.table 'ms_counters'
export interface MsCounter {
    @meta.id
    @db.default.increment 1000
    id: number

    @db.default.now
    at?: number.timestamp

    hits?: number.int
}

// A table in its own schema, referencing one in the default schema
@db.table 'ms_orders'
@db.schema 'ms_shop'
export interface MsOrder {
    @meta.id
    @db.default.increment
    id: long

    @db.rel.FK
    categoryId: MsCategory.id

    @db.column.version
    version: number.int

    note?: string
}

// An increment that is not the primary key: refused
@db.table 'ms_bad_increment'
export interface MsBadIncrement {
    @meta.id
    id: string

    @db.default.increment
    n: number
}

// A foreign key to a unique field that may be empty (rule 22: its index is plain)
@db.table 'ms_ref_targets'
export interface MsRefTarget {
    @meta.id
    id: number.int

    @db.index.unique 'ms_ref_targets_code'
    code?: string
}

@db.table 'ms_ref_sources'
export interface MsRefSource {
    @meta.id
    id: number.int

    @db.rel.FK
    targetCode?: MsRefTarget.code
}

// The same source without the foreign key
@db.table 'ms_ref_sources'
export interface MsRefSourceFree {
    @meta.id
    id: number.int

    @expect.maxLength 255
    targetCode?: string
}

// A self-reference to a unique field: its foreign key waits for the index
@db.table 'ms_slug_nodes'
export interface MsSlugNode {
    @meta.id
    id: number.int

    @db.index.unique 'ms_slug_nodes_slug'
    slug?: string

    @db.rel.FK
    parentSlug?: MsSlugNode.slug
}

// Two unique pairs sharing "a"; a foreign key references the first pair only
@db.table 'ms_pair_parents'
export interface MsPairParent {
    @meta.id
    id: number.int

    @db.index.unique 'ms_pair_ab'
    @db.index.unique 'ms_pair_ac'
    a?: string

    @db.index.unique 'ms_pair_ab'
    b?: string

    @db.index.unique 'ms_pair_ac'
    c?: string
}

@db.table 'ms_pair_children'
export interface MsPairChild {
    @meta.id
    id: number.int

    @db.rel.FK 'pab'
    pa?: MsPairParent.a

    @db.rel.FK 'pab'
    pb?: MsPairParent.b
}

// A self-reference (NO ACTION; the core sets children's parent to NULL)
@db.table 'ms_nodes'
export interface MsNode {
    @meta.id
    id: number.int

    label: string

    @db.rel.FK
    @db.rel.onDelete 'setNull'
    parentId?: MsNode.id
}
