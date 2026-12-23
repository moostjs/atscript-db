@db.table 'geo_places'
export interface GeoPlace {
    @meta.id
    id: string

    name: string

    @db.index.geo
    geo: db.geoPoint
}

@db.table 'geo_places_opt'
export interface GeoPlaceOpt {
    @meta.id
    id: string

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
