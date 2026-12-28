// Fixture for unique-message.spec.ts: the error text of an `@db.index.unique`.

@db.table 'um_places'
export interface UmPlace {
    @meta.id
    id: number

    @db.index.unique 'um_name', 'There is a place with this name already'
    @db.column 'place_name'
    name: string

    @db.index.unique 'um_city_street'
    city: string

    @db.index.unique 'um_city_street', 'This address is already used'
    street: string

    @db.index.unique 'um_code'
    code: string

    @db.index.unique
    slug: string
}

export interface UmNamed {
    @db.index.unique 'um_tenant_name', 'This name is taken'
    name: string
}

@db.table 'um_inherited'
export interface UmInherited extends UmNamed {
    @meta.id
    id: number

    @db.index.unique 'um_tenant_name'
    tenant: string
}

@db.table 'um_owners'
@db.depth.limit 1
export interface UmOwner {
    @meta.id
    id: number

    @db.rel.from
    pets: UmPet[]
}

@db.table 'um_pets'
export interface UmPet {
    @meta.id
    id: number

    @db.index.unique 'um_pet_tag', 'This tag is taken'
    tag: string

    @db.rel.FK
    ownerId: UmOwner.id

    @db.rel.to
    owner?: UmOwner
}
