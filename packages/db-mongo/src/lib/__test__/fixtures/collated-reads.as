// Reads no operation-wide collation can serve: grouped queries (it would merge
// the group keys) and views (the server refuses to override theirs).

@db.table 'cr_makers'
export interface CrMaker {
    @meta.id
    id: number

    @db.column.collate 'nocase'
    name: string

    @db.rel.from
    items?: CrItem[]
}

@db.table 'cr_items'
export interface CrItem {
    @meta.id
    id: number

    @db.index.fulltext 'cr_text'
    body: string

    @db.column 'colour'
    @db.column.collate 'nocase'
    color?: string

    @db.column.collate 'unicode'
    city: string

    @db.column 'sz'
    size: string

    spec: {
        @db.column.collate 'nocase'
        code: string
        kind?: string
    }

    @db.column.collate 'nocase'
    tags?: string[]

    marks?: string[]

    @db.json
    note?: { text: string, parts?: string[] } | string

    @db.index.geo
    at?: db.geoPoint

    @db.rel.FK
    makerId?: CrMaker.id

    @db.rel.to
    maker?: CrMaker
}

// The collation comes from the table column each field refers to.
@db.view 'cr_refs'
@db.view.for CrItem
@db.view.joins CrMaker, `CrMaker.id = CrItem.makerId`
export interface CrRef {
    id: CrItem.id
    tone: CrItem.color
    city: CrItem.city
    size: CrItem.size
    code: CrItem.spec.code
    makerName?: CrMaker.name
}

// Declared on the view field: a byte-wise column made 'nocase', and the reverse.
@db.view 'cr_owns'
@db.view.for CrItem
export interface CrOwn {
    id: CrItem.id

    @db.column.collate 'nocase'
    size: CrItem.size

    @db.column.collate 'binary'
    color: CrItem.color
}

// Inherited with the entry's fields.
@db.view 'cr_extended'
@db.view.for CrItem
export interface CrExtended extends CrItem {
}

@db.view 'cr_chained'
@db.view.for CrRef
export interface CrChained {
    id: CrRef.id
    tone: CrRef.tone
}

@db.view 'cr_totals'
@db.view.for CrItem
export interface CrTotal {
    size: CrItem.size

    @db.agg.max 'color'
    top?: string

    @db.agg.count
    n: number
}

@db.view 'cr_tones'
@db.view.for CrItem
@db.view.having `tone != 'BLUE'`
export interface CrTone {
    tone?: CrItem.color

    @db.agg.count
    n: number

    @db.agg.countDistinct 'spec.code'
    codes: number

    @db.agg.countDistinct 'size'
    sizes: number
}

// (a range compares the exact text)
@db.view 'cr_tone_ranges'
@db.view.for CrItem
@db.view.having `tone >= 'a'`
export interface CrToneRange {
    size: CrItem.size
    tone: CrItem.color

    @db.agg.count
    n: number
}

@db.view 'cr_tone_sizes'
@db.view.for CrItem
export interface CrToneSize {
    size: CrItem.size
    tone: CrItem.color

    @db.agg.count
    n: number
}

// Conditions inside a view compare like a query of the table.
@db.view 'cr_reds'
@db.view.for CrItem
@db.view.filter `color = 'rEd' and size != 's'`
export interface CrRed {
    id: CrItem.id
}

@db.view 'cr_core_items'
@db.view.for CrItem
@db.view.joins CrMaker, `CrMaker.id = CrItem.makerId and CrMaker.name = 'CORE'`, 'left'
export interface CrCoreItem {
    id: CrItem.id
    makerName?: CrMaker.name
}

@db.view 'cr_size_counts'
@db.view.for CrItem
export interface CrSizeCount {
    size: CrItem.size

    @db.agg.count '*', `color = 'Red'`
    reds: number

    @db.agg.count '*', `color != 'RED'`
    others: number

    @db.agg.count '*', `color in ('red', 'BLUE')`
    listed: number

    @db.agg.countDistinct 'spec.code', `color = 'red'`
    codes: number
}

@db.view 'cr_top_reds'
@db.view.for CrItem
@db.view.having `top = 'RED'`
export interface CrTopRed {
    size: CrItem.size

    @db.agg.max 'color'
    top?: string
}
