// Fixture of the shared json-as-stored cases: one object type in every
// placement that stores a value whole.

export interface JasPart {
    label?: string | null
    content?: {
        x?: number | null
        deep?: {
            y?: number
        }
    }
}

export interface JasOther {
    other: string
    extra?: {
        z?: number
    }
}

@db.table 'jas_items'
export interface JasItem {
    @meta.id
    id: number

    @db.json
    plain?: JasPart

    @db.json
    union?: JasPart | JasOther

    mixed?: JasPart | string

    list?: JasPart[]

    outer?: {
        tag?: string
        @db.json
        inner?: JasPart
    }

    @db.encrypted
    secret?: JasPart
}

@db.view 'jas_view'
@db.view.for JasItem
export interface JasView {
    id: JasItem.id
    @db.json
    plain?: JasItem.plain
    @db.json
    union?: JasItem.union
}
