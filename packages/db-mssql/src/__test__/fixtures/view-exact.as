// Exact view columns by what they hold: MONEY and DECIMAL(24, 8) through a
// view (projected and aggregated), FLOAT sums and averages declared decimal
// or long (read as numbers), the exact sum of a BIGINT column.

@db.table 've_items'
export interface VeItem {
    @meta.id
    id: number

    grp: string

    @db.mssql.type 'MONEY'
    amt?: decimal

    @db.column.precision 24, 8
    tiny?: decimal

    qty: number.int

    price?: number

    stamp?: number.int.int64
}

// A plain view: its columns hold the MONEY and DECIMAL(24, 8) values
@db.view 've_money'
@db.view.for VeItem
export interface VeMoney {
    id: VeItem.id

    grp: VeItem.grp

    amt?: VeItem.amt

    tiny?: VeItem.tiny
}

// Aggregates of a MONEY column
@db.view 've_money_agg'
@db.view.for VeItem
export interface VeMoneyAgg {
    grp: VeItem.grp

    @db.agg.sum 'amt'
    total?: VeItem.amt

    @db.agg.min 'amt'
    low?: VeItem.amt

    @db.agg.max 'amt'
    high?: VeItem.amt

    @db.agg.avg 'amt'
    mean?: VeItem.amt
}

// Sums and averages of numbers are FLOATs whatever their declared type; the
// sum of a BIGINT column is an exact DECIMAL(38, 0)
@db.view 've_float_agg'
@db.view.for VeItem
export interface VeFloatAgg {
    grp: VeItem.grp

    @db.agg.sum 'qty'
    qtyLong: long

    @db.agg.sum 'qty'
    qtyDec: decimal

    @db.agg.avg 'price'
    priceAvg?: decimal

    @db.agg.max 'price'
    priceMax?: decimal

    @db.agg.sum 'stamp'
    stampSum?: long
}
