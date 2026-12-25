// Geo (geo.spec.ts, geo.live.spec.ts): GEOGRAPHY points, STDistance search,
// spatial indexes and their lift with the primary key.

@db.table 'geo_listings'
export interface GeoListing {
    @meta.id
    @db.default.increment
    id: number

    title: string

    status: string

    price?: decimal

    @db.index.geo
    geo?: db.geoPoint
}

// A composite key with a renamed column: the order of rows at one distance.
@db.table 'geo_spots'
export interface GeoSpot {
    @meta.id
    @db.column 'zone_code'
    zone: string

    @meta.id
    no: number.int

    name: string

    @db.index.geo
    geo?: db.geoPoint
}

// No primary key: no spatial index (SQL Server needs a clustered key), search scans.
@db.table 'geo_logs'
export interface GeoLog {
    line: string

    @db.index.geo
    geo?: db.geoPoint
}

// Two named geo indexes: a search names the one it reads.
@db.table 'geo_trips'
export interface GeoTrip {
    @meta.id
    id: number.int

    @db.index.geo 'start'
    origin?: db.geoPoint

    @db.index.geo 'end'
    destination?: db.geoPoint
}

// A spatial index over the primary-key changes of geo.live.spec.ts: the key's
// type (v1 → v2, an ALTER of the key column), then the key's columns (v2 → v3).
@db.table 'geo_keys'
export interface GeoKeyV1 {
    @meta.id
    id: number.int

    code: string

    @db.index.geo
    geo?: db.geoPoint
}

@db.table 'geo_keys'
export interface GeoKeyV2 {
    @meta.id
    @db.mssql.type 'BIGINT'
    id: number.int

    code: string

    @db.index.geo
    geo?: db.geoPoint
}

@db.table 'geo_keys'
export interface GeoKeyV3 {
    @db.mssql.type 'BIGINT'
    id: number.int

    @meta.id
    code: string

    @db.index.geo
    geo?: db.geoPoint
}

// The geo index of geo_keys removed.
@db.table 'geo_keys'
export interface GeoKeyV4 {
    @db.mssql.type 'BIGINT'
    id: number.int

    @meta.id
    code: string

    geo?: db.geoPoint
}
