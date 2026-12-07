// Numeric search members (numeric-search-runtime.spec.ts, integer-regex.spec.ts). Since 0.1.150.

@db.table 'nsr_fallback'
export interface NsrFallback {
    @meta.id
    id: number.int

    @db.column.searchable
    title: string

    @db.column.searchable
    refNo: number.int

    @db.column.searchable
    @expect.int
    tag: number

    amount: number
}

@db.table 'nsr_native'
export interface NsrNative {
    @meta.id
    id: number.int

    @db.index.fulltext 'nsr_ft'
    title: string

    @db.index.fulltext 'nsr_ft'
    @db.index.plain
    refNo: number.int

    @db.index.fulltext 'nsr_ft'
    @db.index.unique
    altRefNo?: number.int
}

@db.table 'nsr_codes'
export interface NsrCode {
    @meta.id
    @db.index.fulltext 'nsr_codes_ft'
    id: number.int

    label: string
}

// `@db.column.searchable 'prefix'` on integer fields (fulltext members and the fallback).
@db.table 'nsr_prefix'
export interface NsrPrefix {
    @meta.id
    id: number.int

    @db.index.fulltext 'nsr_prefix_ft'
    title: string

    @db.index.fulltext 'nsr_prefix_ft'
    @db.index.unique
    @db.column.searchable 'prefix'
    @expect.min 10000
    @expect.max 39999
    code: number.int

    @db.index.fulltext 'nsr_prefix_ft'
    @db.index.plain
    @db.column.searchable
    refNo: number.int

    @db.column.searchable 'prefix'
    small: number.int.int16

    @db.column.searchable 'prefix'
    serial: number.int
}

// A view column declares its own 'prefix' (search annotations are not inherited);
// `@expect.min` / `@expect.max` come through the ref.
@db.view 'nsr_prefix_view'
@db.view.for NsrPrefix
export interface NsrPrefixView {
    @meta.id
    id: NsrPrefix.id

    @db.column.searchable 'prefix'
    code: NsrPrefix.code

    small: NsrPrefix.small
}

// A nullable integer is an integer (`T | null` is read as `T`).
@db.table 'nsr_nullable'
export interface NsrNullable {
    @meta.id
    id: number.int

    @db.index.fulltext 'nsr_nullable_ft'
    title: string

    @db.index.fulltext 'nsr_nullable_ft'
    @db.index.unique
    @db.column.searchable 'prefix'
    @expect.min 10000
    @expect.max 39999
    code: number.int | null

    @db.index.fulltext 'nsr_nullable_ft'
    @db.index.plain
    refNo: number.int | null

    @db.column.searchable 'prefix'
    small: number.int.int16 | null

    @db.column.searchable
    note: string | null

    @db.column.searchable
    mixed: number.int | string
}
