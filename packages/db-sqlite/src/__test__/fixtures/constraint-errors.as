// Constraint-error normalisation (constraint-errors.spec.ts). Since 0.1.165.

@db.table 'ce_households'
export interface CeHousehold {
    @meta.id
    id: number.int

    name: string
}

@db.table 'ce_people'
export interface CePerson {
    @meta.id
    id: number.int

    name: string
}

@db.table 'ce_items'
export interface CeItem {
    @meta.id
    id: number.int

    @db.index.unique 'ce_household_name'
    @db.rel.FK
    @db.rel.onDelete 'restrict'
    householdId: CeHousehold.id

    @db.index.unique 'ce_household_name'
    name: string

    @db.index.unique 'ce_code'
    code: string

    @db.rel.FK
    ownerId?: CePerson.id
}

@db.table 'ce_clients'
export interface CeClient {
    @meta.id
    id: number.int

    @db.index.unique 'ce_client_code'
    code: string
}

@db.table 'ce_orders'
export interface CeOrder {
    @meta.id
    id: number.int

    @db.rel.FK
    clientId: CeClient.id

    @db.rel.FK
    ownerId?: CePerson.id

    @db.rel.to
    client?: CeClient
}

@db.table 'ce_notes'
export interface CeNote {
    @meta.id
    id: number.int

    @db.rel.FK
    clientCode: CeClient.code
}

@db.table 'ce_tokens'
export interface CeToken {
    @meta.id
    @db.default.uuid
    id: string

    @db.index.unique 'ce_token_name'
    name: string
}

@db.table 'ce_settings'
export interface CeSettings {
    @meta.id
    @db.default 1
    id: number.int

    theme: string
}

@db.table 'ce_token_uses'
export interface CeTokenUse {
    @meta.id
    id: number.int

    @db.rel.FK
    tokenName: CeToken.name

    @db.rel.to
    token?: CeToken
}

@db.table 'ce_owners'
@db.depth.limit 1
export interface CeOwner {
    @meta.id
    id: number.int

    @db.rel.from
    pets: CePet[]
}

@db.table 'ce_pets'
export interface CePet {
    @meta.id
    id: number.int

    @db.index.unique 'ce_pet_tag', 'This tag is taken'
    tag: string

    @db.index.unique 'ce_owner_pet_name', 'You have a pet with this name already'
    @db.rel.FK
    ownerId: CeOwner.id

    @db.index.unique 'ce_owner_pet_name'
    name: string

    @db.rel.to
    owner?: CeOwner
}
