// `$snippet` search excerpts (search-snippet.spec.ts).

@db.table 'snip_articles'
export interface SnipArticle {
    @meta.id
    id: number.int

    @db.index.fulltext 'snip_ft', 3
    title: string

    @db.index.fulltext 'snip_ft'
    body?: string

    @db.index.fulltext 'snip_ft'
    @db.index.plain
    refNo: number.int

    content: {
        @db.index.fulltext 'snip_ft'
        lead: string
    }

    note: string

    @db.index.fulltext 'snip_other'
    summary: string
}
