// `@db.compute.host` (since 0.1.205): view fields the host fills after the read

@db.table 'vh_users'
export interface VhUser {
    @meta.id
    id: number
    name: string
}

@db.table 'vh_tasks'
export interface VhTask {
    @meta.id
    id: number
    title: string
    status: string
    budget: number

    @db.rel.FK
    ownerId?: VhUser.id

    @db.writeOnly
    secret?: string
}

@db.view 'vh_task_rows'
@db.view.for VhTask
export interface VhTaskRow extends VhTask {
    @meta.label 'Owner'
    @db.compute.host 'ownerId'
    ownerName?: string

    @db.compute.host 'status'
    @db.compute.host 'title'
    summary?: string

    @db.amount.currency 'EUR'
    @db.column.precision 10, 2
    @db.compute.host
    quote?: decimal

    @db.compute `budget * 2`
    doubled: number
}

@db.view 'vh_task_badges'
@db.view.for VhTask
export interface VhTaskBadge {
    title: VhTask.title
    status: VhTask.status

    @db.compute.host
    badge?: string
}

// A host field typed with a table type, an array of one, or `{}`: one value,
// annotations inside its type describe no column of the view
@db.table 'vh_tickets'
export interface VhTicket {
    @meta.id
    id: number

    @db.json
    payload: {
        amount: number
    }

    @db.column.derived
    @db.index.plain 'vh_ticket_amount'
    amount?: VhTicket.payload.amount

    @db.column.version
    version: number

    @db.rel.FK
    ownerId?: VhUser.id

    @db.rel.to
    owner?: VhUser
}

@db.view 'vh_task_tickets'
@db.view.for VhTask
export interface VhTaskTicket {
    id: VhTask.id
    title: VhTask.title
    ownerId?: VhTask.ownerId

    @db.compute.host 'ownerId'
    ticket?: VhTicket

    @db.compute.host 'ownerId'
    tickets?: VhTicket[]

    @db.compute.host 'ownerId'
    empty?: {}
}

// `@db.ignore` with a table type on a table: no columns below it either
@db.table 'vh_notes'
export interface VhNote {
    @meta.id
    id: number
    text: string

    @db.ignore
    draft?: VhTicket

    @db.ignore
    drafts?: VhTicket[]
}
