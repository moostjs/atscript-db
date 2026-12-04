// `@db.writable.create` / `@db.writable.update` over HTTP (writable-lifecycle.spec.ts). Since 0.1.213.

@db.table 'wl_orders'
export interface WlOrder {
    @meta.id
    id: number.int

    @db.writable.create
    code: string

    @db.writable.update
    approvedBy?: string

    title: string
}

@db.view 'wl_order_rows'
@db.view.for WlOrder
@db.view.writable
export interface WlOrderRow extends WlOrder {}
