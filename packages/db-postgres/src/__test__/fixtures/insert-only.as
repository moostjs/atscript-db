@db.table 'io_sites'
@db.depth.limit 3
export interface IoSite {
    @meta.id
    id: number.int
    @db.rel.from
    sensors?: IoSensor[]
}

@db.table 'io_sensors'
@db.depth.limit 2
export interface IoSensor {
    @meta.id
    id: number.int
    name: string
    @db.rel.FK
    siteId?: IoSite.id
    @db.rel.from
    readings?: IoReading[]
}

// Marked as a time series by `db/test-kit/insert-only-cases.ts`
@db.table 'io_readings'
@db.depth.limit 1
export interface IoReading {
    at: number.timestamp
    @db.rel.FK
    sensorId: IoSensor.id
    channel: string
    value: number
    @db.rel.to
    sensor?: IoSensor
}
