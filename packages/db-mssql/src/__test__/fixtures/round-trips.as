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
