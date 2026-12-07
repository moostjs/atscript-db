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

// Column types the filter cast reads: INTEGER, SMALLINT, BIGINT, DOUBLE PRECISION, TEXT.
@db.table 'ns_int_kinds'
export interface NsIntKind {
    @meta.id
    id: number.int

    small: number.int.int16

    big: number.int.int64

    ratio: number

    code: string
}
