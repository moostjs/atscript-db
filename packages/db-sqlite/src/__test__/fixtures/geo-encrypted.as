@db.table 'geo_enc_places'
export interface GeoEncPlace {
    @meta.id
    id: string

    name: string

    @db.index.geo
    geo?: db.geoPoint

    @db.encrypted
    apiToken?: string

    @db.encrypted
    credentials?: {
        user: string
        pwd: string
    }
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
