// Fields left out by an exclusion `$select` (db/test-kit/exclusion-cases.ts)
@db.table 'px_orders'
export interface PxOrder {
    @meta.id
    id: number.int
    note?: string
    address: {
        city: string
        zip?: string
    }
    lines: {
        sku: string
        price: number
        parts?: {
            name: string
            cost: number
        }[]
    }[]
    @db.json
    extra?: {
        open: string
        secret: string
    }
}
