// `@db.writable.create` / `@db.writable.update` (writable-lifecycle.spec.ts). Since 0.1.213.

@db.table 'wl_orders'
@db.depth.limit 1
export interface WlOrder {
    @meta.id
    id: number.int

    @db.index.unique 'wl_order_code'
    @db.writable.create
    code: string

    @db.writable.create
    orderType: string

    @db.writable.create
    address?: {
        street: string
        city: string
    }

    @db.writable.update
    approvedBy?: string

    @db.writable.update
    @db.default 'open'
    status: string

    title: string

    @db.rel.FK 'approver'
    @db.writable.update
    approverId?: WlUser.id

    @db.rel.to 'approver'
    approver?: WlUser

    @db.rel.FK 'customer'
    @db.writable.create
    customerId?: WlUser.id

    @db.rel.to 'customer'
    customer?: WlUser

    @db.rel.from
    lines?: WlLine[]
}

@db.table 'wl_lines'
export interface WlLine {
    @meta.id
    id: number.int

    @db.rel.FK
    @db.writable.create
    orderId: WlOrder.id

    qty: number

    @db.writable.update
    checkedAt?: number
}

@db.table 'wl_users'
@db.depth.limit 1
export interface WlUser {
    @meta.id
    id: number.int

    name: string

    @db.writable.update
    nickname?: string

    @db.rel.from 'approver'
    approved?: WlOrder[]
}
