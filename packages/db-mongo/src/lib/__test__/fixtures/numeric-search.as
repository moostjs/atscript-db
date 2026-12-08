// Integer members of fulltext indexes (numeric-search*.spec.ts). Since 0.1.150.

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

@db.table 'ns_atlas'
@db.mongo.collection
@db.mongo.search.static 'lucene.standard', 0, 'ns_atlas'
export interface NsAtlas {
    @meta.id
    _id: string

    @db.mongo.search.text 'lucene.standard', 'ns_atlas'
    title: string

    @db.index.fulltext 'ns_atlas_ft'
    @db.index.plain
    ref_no: number.int
}

@db.table 'ns_atlas_dynamic'
@db.mongo.collection
@db.mongo.search.dynamic 'lucene.standard'
export interface NsAtlasDynamic {
    @meta.id
    _id: string

    title: string

    @db.index.fulltext 'ns_dyn_ft'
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

// Two fulltext indexes: text 'ns_main' + an integer-only 'ns_ids' (per-index integer members).
@db.table 'ns_two_idx'
export interface NsTwoIdx {
    @meta.id
    id: number.int

    @db.index.fulltext 'ns_main'
    title: string

    @db.index.fulltext 'ns_ids'
    @db.index.unique
    internal_no: number.int
}

// The integer-only index is declared FIRST: the default is still the text one.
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

@db.table 'ns_two_text'
export interface NsTwoText {
    @meta.id
    id: number.int

    @db.index.fulltext 'main_ft'
    notes: string

    @db.index.fulltext 'alt_ft'
    title: string
}

@db.table 'ns_text_plus_int'
export interface NsTextPlusInt {
    @meta.id
    id: number.int

    @db.index.fulltext 'main_ft'
    notes: string

    @db.index.fulltext 'int_ft'
    @db.index.plain
    ref_no: number.int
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
    code?: number.int

    @db.index.fulltext 'ns_prefix_ft'
    @db.index.plain
    ref_no?: number.int
}

// An integer-only index of an unbounded prefix member.
@db.table 'ns_prefix_ids'
export interface NsPrefixId {
    @meta.id
    id: number.int

    @db.index.fulltext 'ns_prefix_ids_ft'
    @db.index.unique
    @db.column.searchable 'prefix'
    no: number.int

    label: string
}

// A static named Atlas index with a prefix member (mapped as a number).
@db.table 'ns_atlas_prefix'
@db.mongo.collection
@db.mongo.search.static 'lucene.standard', 0, 'ns_atlas_prefix'
export interface NsAtlasPrefix {
    @meta.id
    _id: string

    @db.mongo.search.autocomplete 'ns_atlas_prefix', 'nGram'
    name: string

    @db.index.fulltext 'ns_atlas_prefix_ft'
    @db.index.unique
    @db.column.searchable 'prefix'
    @expect.min 10000
    @expect.max 39999
    code: number.int
}

// A static Atlas index with index-level fuzzy: name typeahead (also inside an
// array) next to a banded prefix member and an exact member.
@db.table 'ns_atlas_fuzzy'
@db.mongo.collection
@db.mongo.search.static 'lucene.standard', 1, 'ns_atlas_fuzzy'
export interface NsAtlasFuzzy {
    @meta.id
    _id: string

    @db.mongo.search.autocomplete 'ns_atlas_fuzzy', 'nGram'
    name: string

    contacts: {
        @db.mongo.search.autocomplete 'ns_atlas_fuzzy', 'nGram'
        name: string
    }[]

    @db.index.fulltext 'ns_atlas_fuzzy_ft'
    @db.index.unique
    @db.column.searchable 'prefix'
    @expect.min 10000
    @expect.max 39999
    code: number.int

    @db.index.fulltext 'ns_atlas_fuzzy_ft'
    @db.index.plain
    ref_no: number.int
}

// The same fuzzy index without integer members.
@db.table 'ns_atlas_fuzzy_text'
@db.mongo.collection
@db.mongo.search.static 'lucene.standard', 1, 'ns_atlas_fuzzy_text'
export interface NsAtlasFuzzyText {
    @meta.id
    _id: string

    @db.mongo.search.autocomplete 'ns_atlas_fuzzy_text', 'nGram'
    name: string
}
