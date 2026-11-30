// @db.view.writable and the row-preserving rule (since 0.1.205): a view
// whose rows are 1:1 with its entry table's rows.

@db.table 'vw_customers'
export interface VwCustomer {
    @meta.id
    id: number

    name: string
}

@db.table 'vw_tasks'
export interface VwTask {
    @meta.id
    @db.default.increment
    id: number

    title: string

    status: string

    estimate: number

    spent: number

    @db.rel.FK
    customerId?: VwCustomer.id

    @db.column.version
    version: number.int
}

@db.table 'vw_notes'
export interface VwNote {
    @meta.id
    id: number

    @db.rel.FK
    taskId: VwTask.id

    at: number

    body: string
}

// Eligible: a left join on a primary key, a first-row join, a computed field
@db.view 'vw_task_rows'
@db.view.for VwTask
@db.view.joins VwCustomer, `VwCustomer.id = VwTask.customerId`, 'left'
@db.view.joins VwNote, `VwNote.taskId = VwTask.id`, 'left', `at desc`
@db.view.writable
export interface VwTaskRow extends VwTask {
    customerName?: VwCustomer.name

    lastNote?: VwNote.body

    @db.compute `estimate - spent`
    remaining: number
}

// A grouped view: one row per taskId
@db.view 'vw_note_stats'
@db.view.for VwNote
export interface VwNoteStats {
    taskId: VwNote.taskId

    @db.agg.count
    notes: number
}

// Eligible: a left join on the GROUP BY key of a grouped view
@db.view 'vw_task_note_rows'
@db.view.for VwTask
@db.view.joins VwNoteStats, `VwNoteStats.taskId = VwTask.id`, 'left'
@db.view.writable
export interface VwTaskNoteRow extends VwTask {
    notes?: VwNoteStats.notes
}

// Eligible without `extends`: the table's key restated under its name
@db.view 'vw_explicit_rows'
@db.view.for VwTask
export interface VwExplicitRows {
    @meta.id
    id: VwTask.id

    title: VwTask.title
}

// ── Not row-preserving (each breaks one rule) ─────────────────────────────

@db.view 'vw_materialized'
@db.view.for VwTask
@db.view.materialized
export interface VwMaterialized extends VwTask {}

@db.view 'vw_over_view'
@db.view.for VwTaskRow
export interface VwOverView extends VwTaskRow {}

@db.view 'vw_status_counts'
@db.view.for VwTask
export interface VwStatusCounts {
    status: VwTask.status

    @db.agg.count
    tasks: number
}

@db.view 'vw_open_tasks'
@db.view.for VwTask
@db.view.filter `VwTask.status = 'open'`
export interface VwOpenTasks extends VwTask {}

@db.view 'vw_inner_rows'
@db.view.for VwTask
@db.view.joins VwCustomer, `VwCustomer.id = VwTask.customerId`
export interface VwInnerRows extends VwTask {
    customerName: VwCustomer.name
}

@db.view 'vw_by_title'
@db.view.for VwTask
@db.view.joins VwCustomer, `VwCustomer.name = VwTask.title`, 'left'
export interface VwByTitle extends VwTask {
    namesake?: VwCustomer.id
}

@db.view 'vw_plain_rows'
@db.view.for VwTask
export interface VwPlainRows {
    id: VwTask.id

    title: VwTask.title
}

@db.view 'vw_external'
export interface VwExternal {
    @meta.id
    id: number
}
