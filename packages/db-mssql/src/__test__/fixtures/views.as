// Managed views on SQL Server (Phase 3b): first-row joins, aggregate views
// with exact decimal / long columns, computed columns, JSON leaves, a view
// over a view, a boolean filter, a view in a schema, and a `matches` filter
// (rendering it fails before any statement).

@db.table 'vw_orders'
export interface VwOrder {
    @meta.id
    id: number

    grp: string

    @db.column.precision 10, 2
    price?: decimal

    // 8 decimals: an average of 0 and 5e-8 is 2.5e-8
    @db.column.precision 24, 8
    tiny?: decimal

    big?: long

    qty: number.int

    stamp?: number.int.int64

    done: boolean

    @db.json
    doc?: {
        name?: string
        score?: number
        active?: boolean
        nested?: {
            tag?: string
        }
    }

    // A primitive `@db.json` column: JSON text (`9`, `"x"`)
    @db.json
    level?: number
}

@db.table 'vw_issues'
export interface VwIssue {
    @meta.id
    id: number

    orderId: number

    sev?: number

    raisedAt: number.timestamp

    title: string
}

@db.alias VwIssue
export type VwWorst = VwIssue

// First-row join: the worst issue (severity desc, NULL last; then oldest)
@db.view 'vw_order_worst'
@db.view.for VwOrder
@db.view.joins VwWorst, `VwWorst.orderId = VwOrder.id`, 'left', `sev desc, raisedAt`
export interface VwOrderWorst {
    id: VwOrder.id

    worstId?: VwWorst.id

    worstSev?: VwWorst.sev
}

// The same as an inner join: an order without issues has no row
@db.view 'vw_order_worst_inner'
@db.view.for VwOrder
@db.view.joins VwWorst, `VwWorst.orderId = VwOrder.id`, 'inner', `sev desc, raisedAt`
export interface VwOrderWorstInner {
    id: VwOrder.id

    worstId: VwWorst.id
}

// An aggregate view: counts, a conditional sum, exact sums and averages,
// boolean min / max, a computed column, HAVING
@db.view 'vw_grp_totals'
@db.view.for VwOrder
@db.view.having `n > 0`
export interface VwGrpTotals {
    grp: VwOrder.grp

    @db.agg.count
    n: number

    @db.agg.countDistinct 'qty'
    kinds: number

    @db.agg.sum 'qty', `VwOrder.done = true`
    doneQty: number

    @db.agg.sum 'qty'
    qtySum?: number

    @db.agg.avg 'qty'
    qtyAvg?: number

    @db.agg.sum 'price'
    priceSum?: VwOrder.price

    @db.agg.avg 'tiny'
    tinyAvg?: VwOrder.tiny

    @db.agg.sum 'big'
    bigSum?: VwOrder.big

    @db.agg.avg 'big'
    bigAvg?: decimal

    @db.agg.sum 'stamp'
    stampSum?: number

    @db.agg.min 'done'
    allDone?: VwOrder.done

    @db.agg.max 'done'
    anyDone?: VwOrder.done

    @db.compute `doneQty / qtySum`
    doneShare?: number
}

// A view over a view, with a boolean-free numeric filter
@db.view 'vw_grp_big'
@db.view.for VwGrpTotals
@db.view.filter `VwGrpTotals.n > 1`
export interface VwGrpBig {
    grp: VwGrpTotals.grp

    n: VwGrpTotals.n

    bigSum?: VwGrpTotals.bigSum
}

// A boolean filter; JSON leaves and a primitive JSON root
@db.view 'vw_done_docs'
@db.view.for VwOrder
@db.view.filter `VwOrder.done = true`
export interface VwDoneDocs {
    id: VwOrder.id

    name?: VwOrder.doc.name

    score?: VwOrder.doc.score

    active?: VwOrder.doc.active

    tag?: VwOrder.doc.nested.tag

    level?: VwOrder.level
}

// JSON leaves as GROUP BY key, aggregate source and HAVING operand
@db.view 'vw_tag_totals'
@db.view.for VwOrder
@db.view.having `tag != 'skip' and total > 0`
export interface VwTagTotals {
    tag?: VwOrder.doc.nested.tag

    @db.agg.sum "doc.score"
    total?: VwOrder.doc.score

    @db.agg.count
    items: number
}

// A table and a view in their own schema
@db.table 'vw_shop_orders'
@db.schema 'vw_shop'
export interface VwShopOrder {
    @meta.id
    id: number

    grp: string

    @db.column.precision 10, 2
    price: decimal
}

@db.view 'vw_shop_totals'
@db.schema 'vw_shop'
@db.view.for VwShopOrder
export interface VwShopTotals {
    grp: VwShopOrder.grp

    @db.agg.sum 'price'
    total?: VwShopOrder.price
}

// `matches` in a view filter: refused when it renders, before any statement
@db.view 'vw_matches'
@db.view.for VwOrder
@db.view.filter `VwOrder.grp matches '/^a/i'`
export interface VwMatches {
    id: VwOrder.id
}
