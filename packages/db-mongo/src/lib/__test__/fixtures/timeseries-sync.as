// One table, `ts_sync`, as its model changes over time

@db.table 'ts_sync'
export interface TsPlain {
    @meta.id
    id: number.int
    at: number.timestamp
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
export interface TsBase {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.mongo.timeseries.expireAfter 18000, 'day'
export interface TsExpires {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'day'
export interface TsCoarser {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'second'
export interface TsFiner {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'second'
@db.mongo.timeseries.expireAfter 18000, 'day'
@db.sync.method 'recreate'
export interface TsFinerCopied {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
export interface TsOtherKey {
    at: mongo.timeseries.time
    sensorId: number.int
    @db.mongo.timeseries.key
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsOtherKeyCopied {
    at: mongo.timeseries.time
    sensorId: number.int
    @db.mongo.timeseries.key
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsFromPlain {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
export interface TsAdded {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
    note?: string
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
export interface TsColumns {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    @db.column.renamed 'value'
    amount: number
    @db.default '7'
    rank: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsColumnsCopied {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    @db.column.renamed 'value'
    amount: number
    @db.default '7'
    rank: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'drop'
export interface TsDropped {
    at: mongo.timeseries.time
    sensorId: number.int
    @db.mongo.timeseries.key
    channel: string
    value: number
}

@db.table 'ts_sync2'
@db.table.renamed 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsRenamed {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsAllRenamed {
    @db.column.renamed 'at'
    time: mongo.timeseries.time
    @db.mongo.timeseries.key
    @db.column.renamed 'sensorId'
    device: number.int
    channel: string
    @db.column.renamed 'value'
    amount: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsRenamedIndexed {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    @db.column.renamed 'value'
    @db.index.plain 'by_amount'
    amount: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsRetyped {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: string
}

// A shorter expiry than TsExpires
@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.mongo.timeseries.expireAfter 17000, 'day'
export interface TsExpiresSooner {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.mongo.timeseries.expireAfter 18000, 'day'
@db.sync.method 'recreate'
export interface TsColumnsExpire {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    @db.column.renamed 'value'
    amount: number
}

// The key under a name no stored row has, its rename not declared
@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
export interface TsNewKey {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    deviceId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsNewKeyCopied {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    deviceId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsNewObjectKeyCopied {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    source: {
        site: string
        device: number.int
    }
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsNewTimeCopied {
    time: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'drop'
export interface TsNewKeyDropped {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    deviceId: number.int
    channel: string
    value: number
}

// The later key, first as an ordinary field
@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
export interface TsDeviceAdded {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    deviceId: number.int
    channel: string
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsObjectKey {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    source: {
        site: string
        device: number.int
        rack?: {
            slot: number.int
        }
    }
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsObjectKeyPart {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    source: {
        place: string
        device: number.int
        rack?: {
            slot: number.int
        }
    }
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsObjectKeyBoth {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    source: {
        site: string
        place?: string
        device: number.int
        rack?: {
            slot: number.int
        }
    }
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsObjectKeyNull {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    source: {
        place: string | null
        device: number.int
        rack?: {
            slot: number.int
        }
    }
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsObjectKeyRenamed {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    @db.column.renamed 'source'
    origin: {
        site: string
        device: number.int
        rack?: {
            slot: number.int
        }
    }
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.mongo.timeseries.expireAfter 18000, 'day'
@db.sync.method 'recreate'
export interface TsExpiresRetyped {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: string
}

@db.table 'ts_sync'
export interface TsPlainLess {
    @meta.id
    id: number.int
    at: number.timestamp
    sensorId: number.int
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'recreate'
export interface TsLess {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    value: number
}

@db.table 'ts_sync'
@db.mongo.timeseries 'minute'
@db.sync.method 'drop'
export interface TsRetypedDropped {
    at: mongo.timeseries.time
    @db.mongo.timeseries.key
    sensorId: number.int
    channel: string
    value: string
}
