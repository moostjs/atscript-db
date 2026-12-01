// Thin views: a view that `extends` its entry table (since 0.1.205). A field
// it inherits IS the table's field — it reads the table's own column.

@db.table 'vx_customers'
export interface VxCustomer {
    @meta.id
    id: number

    name: string

    @db.writeOnly
    secret?: string
}

@db.table 'vx_tasks'
export interface VxTask {
    @meta.id
    @db.default.increment
    id: number

    @db.index.plain 'vx_title_idx'
    @db.index.fulltext 'vx_ft'
    title: string

    @db.column 'task_status'
    status: string

    @meta.label 'Customer id'
    @db.rel.FK
    customerId: VxCustomer.id

    @db.rel.to
    customer?: VxCustomer

    // typed after a write-only field of another table — the table's own,
    // plain column
    customerSecret?: VxCustomer.secret

    @db.rel.from
    notes?: VxNote[]

    @db.rel.via VxTaskTag
    tags?: VxTag[]
}

@db.table 'vx_notes'
export interface VxNote {
    @meta.id
    id: number

    @db.rel.FK
    taskId: VxTask.id

    body: string
}

@db.table 'vx_tags'
export interface VxTag {
    @meta.id
    id: number

    label: string
}

@db.table 'vx_task_tags'
export interface VxTaskTag {
    @meta.id
    id: number

    @db.rel.FK
    taskId: VxTask.id

    @db.rel.FK
    tagId: VxTag.id
}

@db.view 'vx_task_rows'
@db.view.for VxTask
@db.view.joins VxCustomer, `VxCustomer.id = VxTask.customerId`, 'left'
export interface VxTaskRow extends VxTask {
    customerName?: VxCustomer.name
}

// A view's OWN field keeps its index annotations (an engine searches the
// view itself); only the inherited ones are the table's
@db.view 'vx_task_search'
@db.view.for VxTask
@db.view.joins VxCustomer, `VxCustomer.id = VxTask.customerId`, 'left'
export interface VxTaskSearch extends VxTask {
    @db.index.fulltext 'vx_customer_ft'
    customerName?: VxCustomer.name
}

// `annotate` blocks on fields a thin view inherits: the block layers the
// view's own annotations over the table's prop, which stays the entry's field

@db.view 'vx_task_labels'
@db.view.for VxTask
export interface VxTaskLabels extends VxTask {}

annotate VxTaskLabels {
    @meta.label 'Customer'
    customerId
}

@db.view 'vx_task_labels_joined'
@db.view.for VxTask
@db.view.joins VxCustomer, `VxCustomer.id = VxTask.customerId`, 'left'
export interface VxTaskLabelsJoined extends VxTask {
    customerName?: VxCustomer.name
}

annotate VxTaskLabelsJoined {
    @meta.label 'Customer'
    customerId
}

@db.view 'vx_task_titles'
@db.view.for VxTask
@db.view.writable
export interface VxTaskTitles extends VxTask {}

annotate VxTaskTitles {
    @meta.label 'Task'
    title

    @meta.label 'Secret'
    customerSecret
}

// An `annotate … as` copy of a thin view (a form's own labels): the fields its
// block names are the copy's own nodes, yet still the ones the view inherits
export annotate VxTaskLabels as VxTaskLabelsForm {
    @meta.label 'Task'
    title

    @meta.label 'Customer'
    customerId

    @meta.label 'Secret'
    customerSecret
}
