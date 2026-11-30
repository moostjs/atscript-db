// A conditional @db.agg.sum over a left join is COALESCE(…, 0): never NULL,
// so its field may be required (since 0.1.205).

@db.table 'vs_tickets'
export interface VsTicket {
    @meta.id
    id: number

    title: string
}

@db.table 'vs_issues'
export interface VsIssue {
    @meta.id
    id: number

    @db.rel.FK
    ticketId: VsTicket.id

    estimate: number

    status: string
}

@db.view 'vs_ticket_estimates'
@db.view.for VsTicket
@db.view.joins VsIssue, `VsIssue.ticketId = VsTicket.id`, 'left'
export interface VsTicketEstimate {
    id: VsTicket.id

    @db.agg.sum 'estimate', `VsIssue.status = 'open'`
    openEstimate: VsIssue.estimate

    @db.agg.sum 'estimate'
    totalEstimate?: VsIssue.estimate
}
