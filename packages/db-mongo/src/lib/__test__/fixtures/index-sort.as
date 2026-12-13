@db.table 'index_sort_events'
export interface EventsAsc {
    @meta.id
    id: number

    @db.index.plain 'by_status_created'
    status: string

    @db.index.plain 'by_status_created'
    createdAt: number
}

@db.table 'index_sort_events'
export interface EventsDesc {
    @meta.id
    id: number

    @db.index.plain 'by_status_created'
    status: string

    @db.index.plain 'by_status_created', 'desc'
    createdAt: number
}
