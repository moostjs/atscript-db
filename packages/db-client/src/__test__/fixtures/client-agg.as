// Typed aggregates on the client (client-aggregate-typing.spec.ts): a decimal
// measure, a relation to filter through, a two-level source.

@db.table 'ca_orders'
export interface CaOrder {
    @meta.id
    id: number

    status: string

    cafeId: number

    total: decimal

    kg: number

    placedAt: number.timestamp

    @db.rel.from
    items?: CaOrderItem[]
}

@db.table 'ca_order_items'
export interface CaOrderItem {
    @meta.id
    id: number

    @db.rel.FK
    orderId: CaOrder.id

    quantity: number

    @db.rel.to
    order?: CaOrder
}
