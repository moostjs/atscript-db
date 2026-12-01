// Fixture for exact-kinds-server.spec.ts: `decimal` stored as Decimal128 and
// `long` as Int64 (since 0.1.209) — top-level, nested, in arrays / JSON values,
// keys, increments, aggregation views and view predicates.

@db.table 'xk_items'
export interface XkItem {
    @meta.id
    id: number

    grp: string

    amount?: decimal

    big?: long

    score?: number

    @db.index.unique 'xk_code'
    code?: decimal

    @db.index.unique 'xk_ref'
    ref?: long

    nested?: {
        price?: decimal
        count?: long
        deeper?: {
            cost?: decimal
        }
    }

    @db.patch.strategy 'merge'
    merged?: {
        price?: decimal
        note?: string
    }

    lines?: {
        price: decimal
    }[]

    // a nullable array (a union): a JSON value too
    ulines?: {
        price: decimal
    }[] | null

    @db.json
    blob?: {
        price: decimal
        big?: long
    }

    spot?: db.geoPoint

    // (geo indexes are top-level only; `$geoWithin` needs none)
    address?: {
        location?: db.geoPoint
    }
}

// A long key filled by the counter; `_id` is the ObjectId.
@db.table 'xk_tickets'
@db.mongo.collection
export interface XkTicket {
    @meta.id
    @db.default.increment
    id: long

    label: string
}

// A long `_id` (no @db.mongo.collection, so the compiler does not check it):
// refused when the table is built.
@db.table 'xk_long_ids'
export interface XkLongId {
    _id: long

    label: string
}

@db.view 'xk_totals'
@db.view.for XkItem
export interface XkTotals {
    grp: XkItem.grp

    @db.agg.sum 'amount'
    total?: XkItem.amount

    @db.agg.sum 'big'
    bigSum?: XkItem.big

    @db.agg.avg 'big'
    bigAvg?: decimal

    @db.agg.max 'big'
    bigMax?: XkItem.big

    @db.agg.sum 'amount'
    totalNum?: number

    @db.agg.sum 'score'
    scoreSum?: number

    @db.agg.count
    n: number
}

// Predicate literals compared with a decimal / long source: `0.1` and `19.99`
// are no doubles there, `'9007199254740993'` is no rounded number.
@db.view 'xk_rich'
@db.view.for XkItem
@db.view.filter `XkItem.amount >= 0.1 and XkItem.big != '9007199254740993'`
@db.view.having `total <= 19.99`
export interface XkRich {
    grp: XkItem.grp

    @db.agg.sum 'amount'
    total?: XkItem.amount

    @db.agg.sum 'amount', `XkItem.amount = 0.1`
    tenths?: XkItem.amount
}

// Literals compared with a decimal / long inside a JSON value or an array:
// stored as written text, so the literal stays text.
@db.view 'xk_json_preds'
@db.view.for XkItem
@db.view.filter `XkItem.blob.price = '6.60' or XkItem.lines.price = '1.10' or XkItem.blob.big = '5'`
export interface XkJsonPreds {
    id: XkItem.id
}
