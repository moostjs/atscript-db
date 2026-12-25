// One column of every type the SQL Server adapter maps (round-trips.live.spec.ts).

@db.table 'rt_values'
export interface RtValue {
    @meta.id
    @db.default.increment
    id: number

    text?: string

    @expect.maxLength 20
    short?: string

    @db.default.uuid
    token: string

    letter?: string.char

    ratio?: number

    tiny?: number.int.uint8

    small?: number.int.int16

    count?: number.int

    wide?: number.int.int64

    @db.column.precision 10, 2
    price?: decimal

    @db.column.precision 38, 18
    big?: decimal

    huge?: long

    flag?: boolean

    @db.default.now
    createdAt?: number.timestamp

    stamp?: number.timestamp

    @db.json
    doc?: {
        b: number
        a: string
    }

    tags?: string[]

    spot?: db.geoPoint

    mixed?: string | number | boolean

    nested?: {
        x?: string
        y?: number
    }
}

// Decimals stored as MONEY / SMALLMONEY (read with all 4 decimals), and one
// the table ignores (no column, so no read of it)
@db.table 'rt_money'
export interface RtMoney {
    @meta.id
    id: number.int

    @db.mssql.type 'MONEY'
    amount?: decimal

    @db.mssql.type 'SMALLMONEY'
    small?: decimal

    @db.column.precision 10, 2
    price?: decimal

    @db.ignore
    shadow?: decimal
}
