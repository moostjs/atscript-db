// `@db.writable.create` / `@db.writable.update` (writable-lifecycle.spec.ts). Since 0.1.213.

@db.table 'wl_orders'
export interface WlOrder {
    @meta.id
    id: number.int

    @db.index.unique 'wl_order_code'
    @db.writable.create
    code: string

    @db.writable.create
    orderType: string

    @db.writable.create
    seats?: number.int

    @db.writable.create
    tags?: string[]

    @db.writable.create
    address?: {
        street: string
        city: string
    }

    @db.writable.update
    approvedBy?: string

    @db.writable.update
    approvedAt: number

    @db.writable.update
    @db.default 'open'
    status: string

    title: string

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
}

export interface WlBase {
    @db.writable.create
    code: string
}

@db.table 'wl_items'
export interface WlItem extends WlBase {
    @meta.id
    id: number.int
}

export annotate WlItem as WlItemDraft {
    @annotate.reset 'db.writable.create'
    code
}

@db.table 'wl_children'
export interface WlChild extends WlBase {
    @meta.id
    id: number.int
}

annotate WlChild {
    @annotate.reset 'db.writable.create'
    code
}

export interface WlAddress {
    @db.writable.create
    street: string
}

@db.table 'wl_nested_use'
export interface WlNestedUse {
    @meta.id
    id: number.int

    address: WlAddress
}

@db.table 'wl_refs'
export interface WlRef {
    @meta.id
    id: number.int

    code: WlOrder.code
}

@db.table 'wl_stamped'
export interface WlStamped {
    @meta.id
    id: number.int

    createdAt: number.timestamp.created

    @db.writable.create
    code?: string

    title: string
}
