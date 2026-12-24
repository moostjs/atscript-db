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
    @db.index.fulltext
    name: string
    @db.rel.FK
    siteId?: IoSite.id
    @db.rel.from
    readings?: IoReading[]
}

@db.table 'io_readings'
@db.depth.limit 1
@db.mongo.timeseries 'minute'
@db.mongo.timeseries.expireAfter 18000, 'day'
export interface IoReading {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    @db.rel.FK
    sensorId: IoSensor.id
    channel: string
    value: number
    @db.rel.to
    sensor?: IoSensor
}

// Times kept as numbers, to be compared and joined with the series
@db.table 'io_marks'
export interface IoMark {
    @meta.id
    id: number.int
    moment: number.timestamp
    label: string
}

@db.view 'io_reading_rows'
@db.view.for IoReading
@db.view.joins IoMark, `IoMark.moment = IoReading.at`, 'left'
@db.view.filter `IoReading.at >= 1767225600000`
export interface IoReadingRow {
    at: IoReading.at
    sensorId: IoReading.sensorId
    value: IoReading.value
    label?: IoMark.label
}

@db.view 'io_marks_before'
@db.view.for IoReading
@db.view.joins IoMark, `IoMark.id = IoReading.sensorId`
@db.view.filter `IoMark.moment < IoReading.at`
export interface IoMarksBefore {
    at: IoReading.at
    moment: IoMark.moment
    value: IoReading.value
}

@db.view 'io_spans'
@db.view.for IoReading
@db.view.having `last > 1767225660000`
export interface IoSpan {
    channel: IoReading.channel
    @db.agg.min 'at'
    first: IoReading.at
    @db.agg.max 'at'
    last: IoReading.at
    @db.agg.count '*', `at > 1767225600000`
    later: number
}

@db.view 'io_span_ends'
@db.view.for IoSpan
@db.view.filter `IoSpan.last > IoSpan.first`
export interface IoSpanEnd {
    channel: IoSpan.channel
    last: IoSpan.last
}
