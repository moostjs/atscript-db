// The SQL Server aggregate rules (aggregates.spec.ts, aggregates.live.spec.ts,
// calendar-bucket.live.spec.ts): rule 7's sums and averages, exact decimal and
// long results and group keys, booleans, text, calendar buckets, a schema.

@db.table 'ag_orders'
export interface AgOrder {
    @meta.id
    id: number

    region: string

    @db.column.precision 10, 2
    price?: decimal

    @db.column.precision 38, 18
    big?: decimal

    @db.mssql.type 'MONEY'
    fee?: decimal

    @db.column.precision 24, 8
    rate?: decimal

    lg?: long

    qty?: number.int

    wide?: number.int.int64

    @db.mssql.type 'BIGINT'
    tally?: number

    ratio?: number

    done?: boolean

    // NVARCHAR(MAX): an order key of first / last, a member of a field list
    label?: string

    @db.column.collate 'binary'
    code?: string

    // NVARCHAR(MAX) holding numbers and text: a number compares as its text
    mixed?: string | number

    @db.json
    doc?: {
        tag?: string
        score?: number
    }

    at?: number.timestamp
}

// A table in its own schema
@db.table 'ag_shop_orders'
@db.schema 'ag_shop'
export interface AgShopOrder {
    @meta.id
    id: number

    region: string

    @db.column.precision 10, 2
    price?: decimal

    at?: number.timestamp
}
