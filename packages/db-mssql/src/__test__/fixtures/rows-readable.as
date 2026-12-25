// Fixture for rows-readable.live.spec.ts: fields added to, renamed in and
// turned into lists on a table with rows.

@db.table 'rr_items'
export interface RrItemV1 {
    @meta.id
    id: number

    name: string
}

// required list and JSON object fields, generated defaults
@db.table 'rr_items'
export interface RrItemV2 {
    @meta.id
    id: number

    name: string

    tags: string[]

    @db.json
    meta: {
        a?: number
    }

    @db.default.now
    at?: number.timestamp

    @db.default.uuid
    ref?: string
}

// a renamed field whose type and nullability change in the same run
@db.table 'rr_items'
export interface RrItemV3 {
    @meta.id
    id: number

    @db.column.renamed 'name'
    @expect.maxLength 40
    title?: string

    tags: string[]

    @db.json
    meta: {
        a?: number
    }

    @db.default.now
    at?: number.timestamp

    @db.default.uuid
    ref?: string
}

// a text field that becomes a list in the same column
@db.table 'rr_notes'
export interface RrNoteV1 {
    @meta.id
    id: number

    labels?: string
}

@db.table 'rr_notes'
export interface RrNoteV2 {
    @meta.id
    id: number

    labels?: string[]
}
