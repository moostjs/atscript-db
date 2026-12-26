// A table whose own rules are in the database: a CHECK and triggers added by hand.

@db.table 'rv_items'
export interface RvItem {
    @meta.id
    id: number.int

    qty: number.int

    name?: string
}
