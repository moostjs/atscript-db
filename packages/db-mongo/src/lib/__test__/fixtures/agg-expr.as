// Fixture for aggregate-expr.spec.ts: query-time arithmetic and first / last
// over a small issue tracker. Mirrored in db-memory / db-mongo.

@db.table 'ae_issues'
export interface AeIssue {
    @meta.id
    id: number

    ticketId: number

    status: string

    price: number

    qty: number

    @db.column 'est_points'
    estimate?: number

    severity: number

    raisedAt?: number.timestamp

    title: string

    flag: boolean

    cost?: decimal
}

// Decimal aggregates (since 0.1.207): values that are not exact in binary.
@db.table 'ae_ledger'
export interface AeLedger {
    @meta.id
    id: number

    grp: string

    // 8 decimal places: group `f` holds 1e-8
    @db.column.precision 24, 8
    amount?: decimal
}

@db.view 'ae_ledger_totals'
@db.view.for AeLedger
export interface AeLedgerTotals {
    grp: AeLedger.grp

    @db.agg.sum 'amount'
    total?: AeLedger.amount

    @db.agg.avg 'amount'
    mean?: AeLedger.amount

    @db.agg.min 'amount'
    low?: AeLedger.amount

    @db.agg.max 'amount'
    high?: AeLedger.amount
}

// `@db.view.having` comparing a decimal aggregate (a `Decimal128`) with a literal
@db.view 'ae_ledger_high'
@db.view.for AeLedger
@db.view.having `high >= 0.2`
export interface AeLedgerHigh {
    grp: AeLedger.grp

    @db.agg.max 'amount'
    high?: AeLedger.amount
}
