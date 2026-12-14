// A view column over a native TIMESTAMP / DATETIME column has its storage
// (view-timestamps.spec.ts)

@db.table 'vt_issues'
export interface VtIssue {
    @meta.id
    id: number

    status: string

    @db.default.now
    openedAt: number.timestamp

    @db.mysql.type 'TIMESTAMP(3)'
    closedAt?: number.timestamp

    @db.mysql.type 'DATETIME'
    dueAt?: number.timestamp

    @db.default.now
    createdAt?: number.timestamp.created
}

@db.view 'vt_issue_rows'
@db.view.for VtIssue
export interface VtIssueRow {
    id: VtIssue.id
    status: VtIssue.status
    openedAt: VtIssue.openedAt

    // the source column's TIMESTAMP(3) wins over the view field's own type
    @db.mysql.type 'TIMESTAMP'
    closedAt?: VtIssue.closedAt

    dueAt?: VtIssue.dueAt
    createdAt?: VtIssue.createdAt
}

@db.view 'vt_issue_stats'
@db.view.for VtIssue
export interface VtIssueStats {
    status: VtIssue.status

    @db.agg.max 'closedAt'
    lastClosedAt?: number

    @db.agg.count
    total: number
}
