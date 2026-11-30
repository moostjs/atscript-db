// AtscriptDbView.refresh() (view-refresh.spec.ts, since 0.1.205)

@db.table 'vr_orders'
export interface VrOrder {
    @meta.id
    id: number

    amount: number
}

@db.view 'vr_order_snapshot'
@db.view.for VrOrder
@db.view.materialized
export interface VrOrderSnapshot {
    id: VrOrder.id
    amount: VrOrder.amount
}

@db.view 'vr_order_live'
@db.view.for VrOrder
export interface VrOrderLive {
    id: VrOrder.id
    amount: VrOrder.amount
}
