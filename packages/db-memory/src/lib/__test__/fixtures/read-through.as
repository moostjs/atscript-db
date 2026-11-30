// Managed views on memory (since 0.1.205): no native views — a projection
// view reads its entry table, any other view is refused.

@db.table 'rt_customers'
export interface RtCustomer {
    @meta.id
    id: number

    name: string

    @db.rel.from
    tasks?: RtTask[]
}

@db.table 'rt_tasks'
export interface RtTask {
    @meta.id
    id: number

    title: string

    status: string

    priority?: number

    estimate: number

    note?: string

    style?: {
        color: string
        size?: string
    }

    @db.rel.FK
    customerId?: RtCustomer.id

    @db.rel.to
    customer?: RtCustomer
}

// A thin view: every field inherited, a filter on a required field
@db.view 'rt_open_tasks'
@db.view.for RtTask
@db.view.filter `RtTask.status != 'done'`
export interface RtOpenTasks extends RtTask {}

// Explicit fields, a filter on an optional field, a host-computed field
@db.view 'rt_task_cards'
@db.view.for RtTask
@db.view.filter `RtTask.priority != 1`
export interface RtTaskCards {
    @meta.id
    id: RtTask.id

    title: RtTask.title

    priority?: RtTask.priority

    style?: RtTask.style

    @db.compute.host 'title'
    badge?: string
}

@db.view 'rt_unranked_tasks'
@db.view.for RtTask
@db.view.filter `RtTask.priority not in (1, 2)`
export interface RtUnrankedTasks {
    @meta.id
    id: RtTask.id

    priority?: RtTask.priority
}

// A thin view of the parent side: its `from` relation is the table's
@db.view 'rt_customer_rows'
@db.view.for RtCustomer
export interface RtCustomerRows extends RtCustomer {}

// Needs a view engine: a join
@db.view 'rt_task_customers'
@db.view.for RtTask
@db.view.joins RtCustomer, `RtCustomer.id = RtTask.customerId`, 'left'
export interface RtTaskCustomers {
    id: RtTask.id

    customerName?: RtCustomer.name
}

// An entry-only encrypted column: its ciphertext must never reach the view
@db.table 'rt_vault'
export interface RtVault {
    @meta.id
    id: number

    label: string

    @db.encrypted
    secret?: string
}

@db.view 'rt_vault_cards'
@db.view.for RtVault
export interface RtVaultCards {
    @meta.id
    id: RtVault.id

    label: RtVault.label
}
