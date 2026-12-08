// `|` groups of alternatives in a `$search` term (grouped-search.spec.ts).

@db.table 'grp_notes'
@db.index.fulltext.match "any", "grp_any"
export interface GrpNote {
    @meta.id
    id: number.int

    @db.index.fulltext 'grp_all'
    body: string

    @db.index.fulltext 'grp_any'
    alt: string
}

@db.table 'grp_people'
@db.index.fulltext.language "none", "grp_name"
export interface GrpPerson {
    @meta.id
    id: number.int

    @db.index.fulltext 'grp_name'
    name: string
}
