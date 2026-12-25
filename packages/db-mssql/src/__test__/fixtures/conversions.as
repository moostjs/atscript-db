// Fixture for conversions.live.spec.ts: type changes over stored values.

// a fraction to an integer, a number to a boolean, a decimal to an integer
@db.table 'cv_nums'
export interface CvNumV1 {
    @meta.id
    @db.default.increment
    id: number

    qty?: number

    n?: number

    price?: decimal
}

@db.table 'cv_nums'
export interface CvNumV2 {
    @meta.id
    @db.default.increment
    id: number

    qty?: number.int

    n?: boolean

    price?: number.int
}

// the same in a rebuilt table
@db.table 'cv_rebuilt'
@db.sync.method 'recreate'
export interface CvRebuiltV1 {
    @meta.id
    @db.default.increment
    id: number

    qty?: number
}

@db.table 'cv_rebuilt'
@db.sync.method 'recreate'
export interface CvRebuiltV2 {
    @meta.id
    @db.default.increment
    id: number

    qty?: number.int
}

// optional numbers become required texts: the fallback is a text
@db.table 'cv_fills'
export interface CvFillV1 {
    @meta.id
    @db.default.increment
    id: number

    v?: number

    w?: number
}

@db.table 'cv_fills'
export interface CvFillV2 {
    @meta.id
    @db.default.increment
    id: number

    @db.default 'none'
    v: string

    w: string
}

@db.table 'cv_refills'
@db.sync.method 'recreate'
export interface CvRefillV1 {
    @meta.id
    @db.default.increment
    id: number

    n?: number.int
}

@db.table 'cv_refills'
@db.sync.method 'recreate'
export interface CvRefillV2 {
    @meta.id
    @db.default.increment
    id: number

    n: string
}

// floats become texts that read back as the same numbers
@db.table 'cv_texts'
export interface CvTextV1 {
    @meta.id
    id: number

    x?: number
}

@db.table 'cv_texts'
export interface CvTextV2 {
    @meta.id
    id: number

    x?: string
}

// safe mode: the type changes, the nullability and the default stay
@db.table 'cv_safe'
export interface CvSafeV1 {
    @meta.id
    @db.default.increment
    id: number

    w?: number

    @db.default 5
    d?: number
}

@db.table 'cv_safe'
export interface CvSafeV2 {
    @meta.id
    @db.default.increment
    id: number

    w: string

    @db.default 7
    d?: number.int
}
