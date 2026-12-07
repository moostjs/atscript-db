// Integer members of fulltext indexes (numeric-search.spec.ts). Since 0.1.150.

@db.table 'ns_items'
export interface NsItem {
    @meta.id
    id: number.int

    @db.index.fulltext 'ns_ft'
    title: string

    @db.index.fulltext 'ns_ft'
    @db.index.plain
    ref_no: number.int

    @db.index.fulltext 'ns_ft'
    @db.index.unique
    alt_no?: number.int
}

@db.table 'ns_codes'
export interface NsCode {
    @meta.id
    @db.index.fulltext 'ns_codes_ft'
    id: number.int

    label: string
}

@db.table 'ns_pairs'
export interface NsPair {
    @meta.id
    tenant: number.int

    @meta.id
    code: number.int

    @db.index.fulltext 'ns_pairs_ft'
    title: string

    @db.index.fulltext 'ns_pairs_ft'
    @db.index.unique
    ref_no: number.int
}

@db.table 'ns_loose'
export interface NsLoose {
    @db.index.fulltext 'ns_loose_ft'
    title: string

    @db.index.fulltext 'ns_loose_ft'
    @db.index.plain
    ref_no: number.int
}

@db.table 'ns_fallback'
export interface NsFallback {
    @meta.id
    id: number.int

    @db.column.searchable
    title: string

    @db.column.searchable
    ref_no: number.int
}

// The integer-only index is declared FIRST: the default text index is still 'ns_main2'.
@db.table 'ns_ids_first'
export interface NsIdsFirst {
    @meta.id
    id: number.int

    @db.index.fulltext 'ns_ids2'
    @db.index.unique
    internal_no: number.int

    @db.index.fulltext 'ns_main2'
    title: string
}

// `@db.column.searchable 'prefix'` members: a fixed band next to an exact member.
@db.table 'ns_prefix'
export interface NsPrefix {
    @meta.id
    id: number.int

    @db.index.fulltext 'ns_prefix_ft'
    title: string

    @db.index.fulltext 'ns_prefix_ft'
    @db.index.unique
    @db.column.searchable 'prefix'
    @expect.min 10000
    @expect.max 39999
    code: number.int

    @db.index.fulltext 'ns_prefix_ft'
    @db.index.plain
    ref_no?: number.int
}

// An integer-only index of an unbounded prefix member (the primary key).
@db.table 'ns_prefix_ids'
export interface NsPrefixId {
    @meta.id
    @db.index.fulltext 'ns_prefix_ids_ft'
    @db.column.searchable 'prefix'
    id: number.int

    label: string
}

// A nullable integer member (`number.int | null`) is an integer member.
@db.table 'ns_nullable'
export interface NsNullable {
    @meta.id
    id: number.int

    @db.index.fulltext 'ns_nullable_ft'
    title: string

    @db.index.fulltext 'ns_nullable_ft'
    @db.index.plain
    ref_no: number.int | null
}
