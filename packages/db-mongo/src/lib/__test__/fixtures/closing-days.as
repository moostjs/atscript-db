// The model of docs/adapters/mongodb-closing-periods.md (the spec compares).
@db.table 'page_counts'
export interface PageCount {
    @meta.id
    @db.default.increment
    id: number

    day: number.timestamp

    siteId: number.int

    page: string

    views: number.int
}

@db.table 'page_count_days'
@db.mongo.timeseries 'day'
export interface PageCountDay {
    day: mongo.timeseries.time

    @db.mongo.timeseries.key
    siteId: number.int

    page: string

    views: number.int

    run: string
}

@db.table 'closed_days'
export interface ClosedDay {
    @meta.id
    day: number.timestamp

    run: string
}
