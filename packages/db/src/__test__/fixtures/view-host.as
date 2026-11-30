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
