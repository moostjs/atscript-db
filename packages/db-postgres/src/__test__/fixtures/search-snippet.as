// `$snippet` search excerpts (search-snippet.spec.ts, search-snippet.live.spec.ts).

@db.table 'snip_articles'
@db.index.fulltext.match "all", "snip_any"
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

    note: string

    @db.index.fulltext 'snip_any'
    summary: string
}

@db.table 'snip_ru'
@db.index.fulltext.language "russian"
export interface SnipRu {
    @meta.id
    id: number.int

    @db.index.fulltext 'snip_ru_ft'
    body: string
}
