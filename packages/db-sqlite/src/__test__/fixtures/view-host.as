// `@db.compute.host` on SQLite (since 0.1.205): no column, inputs read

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

    @db.rel.FK
    ownerId?: VhUser.id

    @db.writeOnly
    secret?: string
}

@db.table 'vh_notes'
export interface VhNote {
    @meta.id
    id: number
    body: string

    @db.ignore
    draft?: string
}

@db.view 'vh_task_rows'
@db.view.for VhTask
export interface VhTaskRow extends VhTask {
    @db.compute.host 'ownerId'
    ownerName?: string

    @db.compute.host 'status'
    @db.compute.host 'title'
    summary?: string
}

@db.view 'vh_task_badges'
@db.view.for VhTask
export interface VhTaskBadge {
    title: VhTask.title
    status: VhTask.status

    @db.compute.host
    badge?: string
}
