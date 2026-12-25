// Fixture for same-name-schemas.spec.ts.
@db.table 'sn_users'
@db.schema 'auth'
export interface SnAuthUser {
    @meta.id
    id: number
}

@db.table 'sn_users'
@db.schema 'shop'
export interface SnShopUser {
    @meta.id
    id: number

    city: string
}
