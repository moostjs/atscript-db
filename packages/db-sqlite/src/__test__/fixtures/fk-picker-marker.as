// `@db.rel.FK` of a type whose values are kept in an array or a JSON column:
// a picker marker there, no constraint of the table.
@db.table 'pm_cities'
export interface PmCity {
    @meta.id
    id: number
    name?: string
}

export interface PmLine {
    note?: string
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    cityId?: PmCity.id
}

@db.table 'pm_orders'
export interface PmOrder {
    @meta.id
    id: number
    lines?: PmLine[]
    more?: {
        lines: PmLine[] | null
    }
    @db.json
    first?: PmLine
    stops?: {
        cityId?: PmCity.id
    }[]
    // stored as columns: a constraint
    main?: PmLine
}

annotate PmOrder {
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    stops.cityId
}
