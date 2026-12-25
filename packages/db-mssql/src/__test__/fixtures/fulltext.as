// Full-text search (fulltext-*.spec.ts, fulltext.live.spec.ts): SQL Server's
// one full-text index per table, its languages, match modes and integer members.

// ── The language and match family (as-test 164) ─────────────────────────────

@db.table 'ft_plain'
export interface FtPlain {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_plain_ft'
    title: string

    @db.index.fulltext 'ft_plain_ft'
    body: string
}

@db.table 'ft_english'
@db.index.fulltext.language "english"
export interface FtEnglish {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_english_ft'
    title: string

    @db.index.fulltext 'ft_english_ft'
    body: string
}

@db.table 'ft_russian'
@db.index.fulltext.language "russian"
export interface FtRussian {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_russian_ft'
    title: string

    @db.index.fulltext 'ft_russian_ft'
    body: string
}

@db.table 'ft_none'
@db.index.fulltext.language "none"
export interface FtNone {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_none_ft'
    title: string

    @db.index.fulltext 'ft_none_ft'
    body: string
}

@db.table 'ft_all'
@db.index.fulltext.match "all"
export interface FtAll {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_all_ft'
    title: string

    @db.index.fulltext 'ft_all_ft'
    body: string
}

@db.table 'ft_any'
@db.index.fulltext.match "any"
export interface FtAny {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_any_ft'
    title: string

    @db.index.fulltext 'ft_any_ft'
    body: string
}

// Groups of alternatives (as-test 182): no language, every group required.
@db.table 'ft_notes'
@db.index.fulltext.language "none"
@db.index.fulltext.match "all"
export interface FtNotes {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_notes_ft'
    title: string

    @db.index.fulltext 'ft_notes_ft'
    body: string
}

@db.table 'ft_ru_notes'
@db.index.fulltext.language "russian"
@db.index.fulltext.match "all"
export interface FtRuNotes {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_ru_notes_ft'
    body: string
}

// ── Integer members, exact decimals, a column named like the rank's ─────────

@db.table 'ft_numbers'
export interface FtNumbers {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_numbers_ft'
    title: string

    @db.index.fulltext 'ft_numbers_ft'
    @db.index.plain
    refNo: number.int

    @db.index.fulltext 'ft_numbers_ft'
    @db.index.unique
    altRefNo?: number.int

    price?: decimal

    rank?: number.int
}

// Integer members only: no physical index, matched by number.
@db.table 'ft_codes'
export interface FtCodes {
    @meta.id
    @db.index.fulltext 'ft_codes_ft'
    id: number.int

    label: string
}

// A key of two columns: no full-text index (rule 16).
@db.table 'ft_pairs'
export interface FtPairs {
    @meta.id
    tenant: number.int

    @meta.id
    code: number.int

    @db.index.fulltext 'ft_pairs_ft'
    title: string
}

// Two groups in two languages sharing a column, and a group of language "none".
@db.table 'ft_mixed'
@db.index.fulltext.language "english", "ft_mixed_en"
@db.index.fulltext.language "russian", "ft_mixed_ru"
@db.index.fulltext.language "none", "ft_mixed_tags"
export interface FtMixed {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_mixed_en'
    @db.index.fulltext 'ft_mixed_ru'
    title: string

    @db.index.fulltext 'ft_mixed_en'
    body: string

    @db.index.fulltext 'ft_mixed_ru'
    note: string

    @db.index.fulltext 'ft_mixed_tags'
    tags: string
}

// Finnish: SQL Server 2022 has no Finnish word breaker.
@db.table 'ft_finnish'
@db.index.fulltext.language "finnish"
export interface FtFinnish {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_finnish_ft'
    title: string
}

// ── Schema sync of one table (`ft_docs`) ────────────────────────────────────

@db.table 'ft_docs'
export interface FtDoc {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_docs_ft'
    title: string

    @db.index.fulltext 'ft_docs_ft'
    body?: string

    tip?: string
}

@db.table 'ft_docs'
@db.index.fulltext.language "russian"
export interface FtDocRussian {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_docs_ft'
    title: string

    @db.index.fulltext 'ft_docs_ft'
    body?: string

    tip?: string
}

@db.table 'ft_docs'
@db.index.fulltext.match "all"
export interface FtDocAll {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_docs_ft'
    title: string

    @db.index.fulltext 'ft_docs_ft'
    body?: string

    tip?: string
}

// No fulltext group any more: the index is dropped.
@db.table 'ft_docs'
export interface FtDocUnindexed {
    @meta.id
    id: number.int

    title: string

    body?: string

    tip?: string
}

// `title` takes a length (a type change of an indexed column).
@db.table 'ft_docs'
export interface FtDocShortTitle {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_docs_ft'
    @expect.maxLength 200
    title: string

    @db.index.fulltext 'ft_docs_ft'
    body?: string

    tip?: string
}

// `body` is gone (a drop of an indexed column).
@db.table 'ft_docs'
export interface FtDocNoBody {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_docs_ft'
    title: string

    tip?: string
}

// The key becomes a long (a type change of the full-text key).
@db.table 'ft_docs'
export interface FtDocLongKey {
    @meta.id
    id: long

    @db.index.fulltext 'ft_docs_ft'
    title: string

    @db.index.fulltext 'ft_docs_ft'
    body?: string

    tip?: string
}

// Renamed table and column: the index follows.
@db.table 'ft_pages'
@db.table.renamed 'ft_docs'
export interface FtPage {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_docs_ft'
    @db.column.renamed 'title'
    heading: string

    @db.index.fulltext 'ft_docs_ft'
    body?: string

    tip?: string
}

// `title` also joins a plain index: its key length (NVARCHAR(255)) is a type change.
@db.table 'ft_docs'
export interface FtDocTitleIndexed {
    @meta.id
    id: number.int

    @db.index.fulltext 'ft_docs_ft'
    @db.index.plain 'ft_docs_title'
    title: string

    @db.index.fulltext 'ft_docs_ft'
    body?: string

    tip?: string
}
