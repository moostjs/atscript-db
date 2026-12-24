// Fixture for select-nothing.spec.ts: views and a table without a preferred id,
// with write-only, computed, nested, JSON and ignored fields.

@db.table 'sn_secrets'
export interface SnSecret {
    @meta.id
    id: number

    name: string

    @db.writeOnly
    pin: number

    address: {
        city: string

        @db.writeOnly
        zip: string
    }

    @db.json
    extra: {
        open: string
    }

    @db.ignore
    local?: string

    @db.rel.from
    notes: SnNote[]
}

@db.table 'sn_notes'
export interface SnNote {
    @meta.id
    id: number

    text: string

    @db.writeOnly
    token: string

    @db.rel.FK
    secretId: SnSecret.id

    @db.rel.to
    secret?: SnSecret

    @db.rel.FK
    carrierId?: SnCarrier.id

    @db.rel.to
    carrier?: SnCarrier
}

// (the spec seals `id` at runtime: the compiler refuses a write-only key)
@db.table 'sn_carriers'
export interface SnCarrier {
    @meta.id
    id: string

    label: string
}

@db.view 'sn_view'
@db.view.for SnSecret
export interface SnView {
    id: SnSecret.id
    name: SnSecret.name
    pin: SnSecret.pin
    address: SnSecret.address

    @db.json
    extra: SnSecret.extra

    @db.compute `pin * 2`
    doubled: number
}

@db.table 'sn_log'
export interface SnLog {
    line: string

    @db.writeOnly
    token: string
}

@db.table 'sn_sealed_id'
@db.table.preferredId.uniqueIndex 'by_code'
export interface SnSealedId {
    @meta.id
    id: number

    @db.writeOnly
    @db.index.unique 'by_code'
    code: string
}
