@db.table 'creds'
@db.mongo.collection
export interface Creds {
    // Required unique field → plain unique index (no nulls possible).
    @db.index.unique 'username_idx'
    username: string

    // Optional unique string → present-only (partial) unique index.
    @db.index.unique 'email_idx'
    email?: string.email

    // Optional unique NON-string → the filter's range must be derived from the
    // design type (regression guard for the number case).
    @db.index.unique 'extid_idx'
    externalId?: number

    // Composite unique over a required + an optional field. The partial filter
    // must cover only the optional field, matching SQL NULLS DISTINCT.
    @db.index.unique 'tenant_handle_idx'
    tenantId: string

    @db.index.unique 'tenant_handle_idx'
    handle?: string

    // Optional unique mongo.objectId → stored as a native ObjectId.
    @db.index.unique 'extref_idx'
    externalRef?: mongo.objectId

    // Composite unique over TWO optional fields → partial filter must $and both,
    // with clauses sorted by field name for a stable round-trip.
    @db.index.unique 'pair_idx'
    zeta?: string

    @db.index.unique 'pair_idx'
    alpha?: string
}

// One optional unique field per scalar kind (present-only-unique-server.spec.ts)
@db.table 'pu_people'
export interface PuPerson {
    @meta.id
    id: number

    @db.index.unique 'pu_email'
    @db.column.collate 'nocase'
    email?: string

    @db.index.unique 'pu_code'
    code?: string

    @db.index.unique 'pu_num'
    num?: number

    @db.index.unique 'pu_price'
    price?: decimal

    @db.index.unique 'pu_big'
    big?: long

    @db.index.unique 'pu_flag'
    flag?: boolean

    @db.index.unique 'pu_ref'
    ref?: mongo.objectId

    profile?: {
        @db.index.unique 'pu_nested'
        ref?: mongo.objectId
    }
}
