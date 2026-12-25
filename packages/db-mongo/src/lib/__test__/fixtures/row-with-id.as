// Models that do not declare the `_id` a read answers.
@db.table 'ri_items'
export interface RiItem {
    @meta.id
    sku: string

    name: string

    note?: string
}

@db.table 'ri_logs'
export interface RiLog {
    level: number

    note?: string
}
