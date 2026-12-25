// countDistinct over a field list, conditional aggregates ($where) and
// two-level aggregates ($from) — aggregates.live.spec.ts. The same fixture,
// data and expectations run on every adapter.

@db.table 'al_sales'
export interface AlSale {
    @meta.id
    id: number

    region: string

    customerId?: number

    productId?: number

    status: string

    @db.column 'amount_cents'
    amount?: number

    qty: number

    place?: number.int

    createdAt: number.timestamp

    paid: boolean

    shipping: {
        city?: string
    }

    tags?: string[]
}
