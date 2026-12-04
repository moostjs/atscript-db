// `@db.writable.create` / `@db.writable.update` (writable-lifecycle.spec.ts). Since 0.1.213.

@db.table 'wl_orders'
export interface WlOrder {
    @meta.id
    id: number.int

    @db.writable.create
    code: string

    @db.writable.create
    address?: {
        street: string
        city: string
    }

    @db.writable.update
    approvedBy?: string

    title: string
}
