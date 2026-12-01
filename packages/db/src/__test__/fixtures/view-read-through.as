// Read-through views (since 0.1.205): a backend without native views reads a
// managed PROJECTION view through its entry table (rules T1–T6); any other
// view is refused.

@db.table 'rt_customers'
export interface RtCustomer {
    @meta.id
    id: number

    name: string
}

@db.table 'rt_tasks'
export interface RtTask {
    @meta.id
    id: number

    title: string

    status: string

    priority?: number

    @db.json
    points?: number

    @db.rel.FK
    customerId?: RtCustomer.id

    @db.rel.to
    customer?: RtCustomer
}

// ── Projection views ────────────────────────────────────────────────────

// A thin view: inherited fields, a filter, an ignored field
@db.view 'rt_open_tasks'
@db.view.for RtTask
@db.view.filter `RtTask.status != 'done'`
export interface RtOpenTasks extends RtTask {
    @db.ignore
    label?: string
}

// Explicit same-name fields: a chain ref and an untyped field
@db.view 'rt_task_titles'
@db.view.for RtTask
@db.view.filter `RtTask.status not in ('done', 'void') and not (RtTask.title = '')`
export interface RtTaskTitles {
    @meta.id
    id: RtTask.id

    title: RtTask.title

    status: string
}

// ── Not projections (each breaks one rule) ──────────────────────────────

@db.view 'rt_materialized'
@db.view.for RtTask
@db.view.materialized
export interface RtMaterialized extends RtTask {}

@db.view 'rt_over_view'
@db.view.for RtOpenTasks
export interface RtOverView {
    id: RtOpenTasks.id

    title: RtOpenTasks.title
}

@db.view 'rt_with_customer'
@db.view.for RtTask
@db.view.joins RtCustomer, `RtCustomer.id = RtTask.customerId`, 'left'
export interface RtWithCustomer {
    id: RtTask.id

    customerName?: RtCustomer.name
}

@db.view 'rt_status_counts'
@db.view.for RtTask
export interface RtStatusCounts {
    status: RtTask.status

    @db.agg.count
    tasks: number
}

@db.view 'rt_doubled'
@db.view.for RtTask
export interface RtDoubled {
    id: RtTask.id

    priority?: RtTask.priority

    @db.compute `priority * 2`
    doubled?: number
}

@db.view 'rt_renamed'
@db.view.for RtTask
export interface RtRenamed {
    id: RtTask.id

    name: RtTask.title
}

@db.view 'rt_recolumned'
@db.view.for RtTask
export interface RtRecolumned {
    id: RtTask.id

    @db.column 'task_title'
    title: RtTask.title
}

@db.view 'rt_json_points'
@db.view.for RtTask
export interface RtJsonPoints {
    id: RtTask.id

    points?: RtTask.points
}

@db.view 'rt_field_compare'
@db.view.for RtTask
@db.view.filter `RtTask.title = RtTask.status`
export interface RtFieldCompare extends RtTask {}

@db.view 'rt_not_optional'
@db.view.for RtTask
@db.view.filter `not (RtTask.priority > 3)`
export interface RtNotOptional extends RtTask {}

@db.view 'rt_external'
export interface RtExternal {
    @meta.id
    id: number
}

@db.view 'rt_null_list'
@db.view.for RtTask
@db.view.filter `RtTask.status not in ('done', null)`
export interface RtNullList extends RtTask {}

// a table whose key the store assigns, and a projection view over it
@db.table 'rt_store_keyed'
export interface RtStoreKeyed {
    @meta.id
    @db.default.store
    id: string

    title: string
}

@db.view 'rt_store_keyed_rows'
@db.view.for RtStoreKeyed
export interface RtStoreKeyedRows extends RtStoreKeyed {}
