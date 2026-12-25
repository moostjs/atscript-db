// The shared aggregate-expression fixture (aggregates.live.spec.ts): query-time
// arithmetic and first / last over a small issue tracker, and decimal
// aggregates. The same as the other adapters' agg-expr.as (tables only).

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
