// `$snippet` over HTTP (search-snippet.spec.ts).

@db.table 'snippet_docs'
export interface SnippetDoc {
    @meta.id
    id: number.int

    @db.index.fulltext 'snippet_ft', 2
    title: string

    @db.index.fulltext 'snippet_ft'
    body: string

    @db.index.fulltext 'snippet_private'
    secret: string

    @db.writeOnly
    pin?: string

    note: string
}

@db.table 'snippet_fallback'
export interface SnippetFallback {
    @meta.id
    id: number.int

    @db.column.searchable
    body: string
}
