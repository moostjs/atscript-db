// Foreign keys inside a plain nested object.
@db.table 'nf_cities'
export interface NfCity {
    @meta.id
    id: number
    name?: string
}

@db.table 'nf_shops'
export interface NfShop {
    @meta.id
    id: number

    address?: {
        zip?: string
        @db.rel.FK
        @db.rel.onDelete 'setNull'
        cityId?: NfCity.id
        geo?: {
            note?: string
            @db.rel.FK 'region'
            @db.rel.onDelete 'setDefault'
            @db.default '1'
            regionId?: NfCity.id
        }
    }
}

@db.table 'nf_offices'
export interface NfOffice {
    @meta.id
    id: number

    site?: {
        zip?: string
        @db.rel.FK
        @db.rel.onDelete 'cascade'
        cityId: NfCity.id
    }
}

@db.table 'nf_depots'
export interface NfDepot {
    @meta.id
    id: number

    @db.patch.strategy 'merge'
    site: {
        zip?: string
        @db.rel.FK
        @db.rel.onDelete 'restrict'
        cityId: NfCity.id
    }
}
