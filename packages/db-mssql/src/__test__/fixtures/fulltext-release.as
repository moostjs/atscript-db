// The full-text index around structural steps (fulltext-release.live.spec.ts):
// released only where SQL Server refuses the step, never inside the column
// transaction, and back as it was when the step fails.

// ── A step that fails after the release ────────────────────────────────────

@db.table 'ftr_narrow'
export interface FtrNarrow {
    @meta.id
    id: number.int

    @db.index.fulltext 'ftr_narrow_ft'
    title: string
}

// `title` takes a length a stored title is longer than: the column step fails.
@db.table 'ftr_narrow'
export interface FtrNarrowShort {
    @meta.id
    id: number.int

    @db.index.fulltext 'ftr_narrow_ft'
    @expect.maxLength 10
    title: string
}

// ── Rename, retype, rename back ─────────────────────────────────────────────

@db.table 'ftr_docs'
export interface FtrDoc {
    @meta.id
    id: number.int

    @db.index.fulltext 'ftr_docs_ft'
    title: string

    @db.index.fulltext 'ftr_docs_ft'
    body?: string
}

// `title` renamed and given a length in one sync.
@db.table 'ftr_docs'
export interface FtrDocHeading {
    @meta.id
    id: number.int

    @db.index.fulltext 'ftr_docs_ft'
    @db.column.renamed 'title'
    @expect.maxLength 200
    heading: string

    @db.index.fulltext 'ftr_docs_ft'
    body?: string
}

// Renamed back, nothing else.
@db.table 'ftr_docs'
export interface FtrDocTitle {
    @meta.id
    id: number.int

    @db.index.fulltext 'ftr_docs_ft'
    @db.column.renamed 'heading'
    @expect.maxLength 200
    title: string

    @db.index.fulltext 'ftr_docs_ft'
    body?: string
}

// ── A default change of a searched field ────────────────────────────────────

@db.table 'ftr_dflt'
export interface FtrDefault {
    @meta.id
    id: number.int

    @db.index.fulltext 'ftr_dflt_ft'
    @db.default "draft"
    title: string
}

@db.table 'ftr_dflt'
export interface FtrDefaultFinal {
    @meta.id
    id: number.int

    @db.index.fulltext 'ftr_dflt_ft'
    @db.default "final"
    title: string
}

// ── A lifted plain index that a searched field joins ───────────────────────

@db.table 'ftr_pair'
export interface FtrPair {
    @meta.id
    id: number.int

    @db.index.plain 'ftr_pair_ab'
    a: string

    @db.index.fulltext 'ftr_pair_ft'
    title: string
}

// `a` is retyped (its index lifted); `title` joins that index (narrowed on restore).
@db.table 'ftr_pair'
export interface FtrPairJoined {
    @meta.id
    id: number.int

    @db.index.plain 'ftr_pair_ab'
    @expect.maxLength 100
    a: string

    @db.index.fulltext 'ftr_pair_ft'
    @db.index.plain 'ftr_pair_ab'
    title: string
}

// ── A key of two columns becoming one (safe mode skips the rebuild) ────────

@db.table 'ftr_keys'
export interface FtrKeys {
    @meta.id
    tenant: number.int

    @meta.id
    code: number.int

    @db.index.fulltext 'ftr_keys_ft'
    title: string
}

@db.table 'ftr_keys'
export interface FtrKeysSingle {
    tenant: number.int

    @meta.id
    code: number.int

    @db.index.fulltext 'ftr_keys_ft'
    title: string
}
