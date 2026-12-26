// `$inc` / `$dec` / `$mul` on fields with limits (the shared op-limits cases).

@db.table 'ol_counters'
export interface OlCounter {
    @meta.id
    id: number.int

    @db.index.unique 'ol_code'
    code: string.required

    group: string

    @expect.min 0
    @expect.max 40
    hours: number.int

    free: number.int

    @expect.max 1
    share?: number

    @expect.exclusiveMin 0
    @expect.exclusiveMax 10
    open?: number

    @db.column 'small_no'
    small?: number.int.int16

    @expect.max 50, 'At most fifty'
    maybe?: number.int

    @db.patch.strategy 'merge'
    stats?: {
        @expect.min 0
        stock: number.int
        note?: string
    }

    tags: string[]

    @db.column.version
    version: number.int
}
