// Ignored object-typed fields on a document adapter: nothing below them is a
// column — schema sync must not plan, unset or backfill their paths.
@db.table 'io_notes'
export interface IoNote {
    @meta.id
    id: number

    @db.ignore
    extra?: {
        code: string
    }

    meta: {
        label: string

        @db.ignore
        cache?: {
            hits: number
        }
    }
}
