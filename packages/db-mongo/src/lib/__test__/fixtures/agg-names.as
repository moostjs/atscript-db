// Grouped reads whose names need care on MongoDB: nested fields (a result
// name with a dot), renamed and derived group keys.
@db.table 'an_sales'
export interface AnSale {
    @meta.id
    id: number

    region?: string

    @db.column 'chan'
    channel?: string

    address: {
        zip: string
        city?: string
    }

    meta: {
        a: number
        due: decimal
    }

    soldAt: number.timestamp

    @db.json
    extra?: { tag?: string }

    @db.column.derived
    tag?: AnSale.extra.tag

    qty: number
}

@db.table 'an_docs'
export interface AnDoc {
    @meta.id
    _id: string

    kind: string
}
