// touchMany (touch-many.spec.ts): a numeric version column.

@db.table 'tm_items'
export interface TmItem {
    @meta.id
    id: number.int

    name: string

    @db.column.version
    version: number.int
}

// A key of four columns: a touchMany chunk of 500 keys binds 2,500 values
@db.table 'tm_quads'
export interface TmQuad {
    @meta.id
    a: number.int

    @meta.id
    b: number.int

    @meta.id
    c: number.int

    @meta.id
    d: number.int

    @db.column.version
    version: number.int
}
