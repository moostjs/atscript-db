// Fixture for sync-keeps-rows.spec.ts: a parent table in several versions, and its children.
@db.table 'sk_customers'
export interface SkCustomers {
    @meta.id
    id: number

    name: string

    zip: string

    note?: string
}

@db.table 'sk_customers'
@db.sync.method 'drop'
export interface SkCustomersDropped {
    @meta.id
    id: number

    name: string

    zip: number

    note?: string
}

@db.table 'sk_orders'
export interface SkOrders {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    customerId: SkCustomers.id
}

@db.table 'sk_invoices'
export interface SkInvoices {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'setNull'
    payerId?: SkCustomers.id
}

@db.table 'sk_other'
export interface SkOther {
    @meta.id
    id: number
}

@db.table 'sk_places'
export interface SkPlacesJson {
    @meta.id
    id: number

    @db.json
    addr: { city: string, zip: string }
}

@db.table 'sk_places'
export interface SkPlaces {
    @meta.id
    id: number

    addr: { city: string, zip: number }
}
