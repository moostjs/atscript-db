// Values compared whole (whole-values.spec.ts) next to a nested object, which is not.

@db.table 'wv_places'
export interface WvPlace {
    @meta.id
    id: number

    geo?: db.geoPoint

    pair?: [string, number]

    @db.json
    prefs?: {
        theme: string
        size?: number
    }

    contact?: {
        city: string
    }
}
