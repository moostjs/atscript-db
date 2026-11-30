// `@db.view.materialized` on PostgreSQL: a native materialized view, stale
// until `refresh()` (view-materialized.live.spec.ts, since 0.1.205).

@db.table 'vm_orders'
export interface VmOrder {
    @meta.id
    id: number

    customer: string
    amount: number
}

@db.view 'vm_big_orders'
@db.view.for VmOrder
@db.view.filter `VmOrder.amount > 100`
@db.view.materialized
export interface VmBigOrder {
    id: VmOrder.id
    customer: VmOrder.customer
    amount: VmOrder.amount
}

// Its filter changed: sync drops the materialized view and creates it again
@db.view 'vm_big_orders'
@db.view.for VmOrder
@db.view.filter `VmOrder.amount > 500`
@db.view.materialized
export interface VmBigOrderV2 {
    id: VmOrder.id
    customer: VmOrder.customer
    amount: VmOrder.amount
}

// No longer materialized: a plain, always-live view
@db.view 'vm_big_orders'
@db.view.for VmOrder
@db.view.filter `VmOrder.amount > 500`
export interface VmBigOrderPlain {
    id: VmOrder.id
    customer: VmOrder.customer
    amount: VmOrder.amount
}

// A view over a table, both in a `@db.schema`: sync probes, creates, drops
// and renames them there — never a same-named object of the connection's
// current schema
@db.table 'vm_app_orders'
@db.schema 'r21_app'
export interface VmAppOrder {
    @meta.id
    id: number

    amount: number
}

@db.view 'vm_app_big'
@db.schema 'r21_app'
@db.view.for VmAppOrder
@db.view.filter `VmAppOrder.amount > 100`
@db.view.materialized
export interface VmAppBig {
    id: VmAppOrder.id
    amount: VmAppOrder.amount
}

@db.view 'vm_app_big'
@db.schema 'r21_app'
@db.view.for VmAppOrder
@db.view.filter `VmAppOrder.amount > 500`
@db.view.materialized
export interface VmAppBigV2 {
    id: VmAppOrder.id
    amount: VmAppOrder.amount
}

// The table renamed in its schema
@db.table 'vm_app_orders2'
@db.table.renamed 'vm_app_orders'
@db.schema 'r21_app'
export interface VmAppOrderRenamed {
    @meta.id
    id: number

    amount: number
}

// An external view: a materialized view created outside sync
@db.view 'vm_order_counts'
export interface VmOrderCounts {
    customer: string
    orders: number
}
