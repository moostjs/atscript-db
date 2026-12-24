// A time the server fills in and one the app writes (utc-session.live.spec.ts).

@db.table 'us_items'
export interface UsItem {
    @meta.id
    id: number

    @db.default.now
    createdAt?: number.timestamp

    @db.mysql.type 'TIMESTAMP(3)'
    writtenAt?: number.timestamp

    @db.mysql.type 'DATETIME(3)'
    wallAt?: number.timestamp

    plainAt?: number.timestamp

    @db.mysql.type 'DATETIME(3)'
    @db.default.now
    filledWallAt?: number.timestamp

    @db.mysql.type 'BIGINT'
    @db.default.now
    filledEpochAt?: number.timestamp
}
