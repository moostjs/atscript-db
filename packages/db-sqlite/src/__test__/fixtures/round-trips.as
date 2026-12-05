// Statements per call (round-trips.spec.ts): deleteOne by an id that fits the
// primary key AND a unique index, and the one-row ignore-insert. Since 0.1.216.

// A text key beside a text unique key: "abc" can name two rows.
@db.table 'rt_users'
export interface RtUser {
    @meta.id
    id: string

    @db.index.unique 'rt_users_email'
    email: string

    tenant: string
}

// A `string.uuid` key: an id that is no uuid cannot be one of its keys.
@db.table 'rt_accounts'
export interface RtAccount {
    @meta.id
    id: string.uuid

    @db.index.unique 'rt_accounts_email'
    email: string
}

// A key the column compares case-insensitively.
@db.table 'rt_codes'
export interface RtCode {
    @meta.id
    @db.column.collate 'nocase'
    code: string

    @db.index.unique 'rt_codes_alias'
    alias: string
}

// A parent the database cascades into (native foreign keys).
@db.table 'rt_orgs'
export interface RtOrg {
    @meta.id
    id: string

    @db.index.unique 'rt_orgs_code'
    code: string

    @db.rel.from
    members?: RtMember[]
}

@db.table 'rt_members'
export interface RtMember {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    orgId: RtOrg.id

    @db.rel.to
    org?: RtOrg
}

// A child that forbids deleting its parent (native RESTRICT).
@db.table 'rt_pins'
export interface RtPin {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'restrict'
    userId: RtUser.id
}

// A number key next to a text unique key: SQLite equals "0042" to 42.
@db.table 'rt_products'
export interface RtProduct {
    @meta.id
    id: number

    @db.index.unique 'rt_products_code'
    code: string
}

// A case-insensitive key whose validator accepts lower case only.
@db.table 'rt_slugs'
export interface RtSlug {
    @meta.id
    @db.column.collate 'nocase'
    @expect.pattern '^[a-z0-9-]+$'
    slug: string

    @db.index.unique 'rt_slugs_title'
    title: string
}

// Three identifications: a case-insensitive key, then two text unique keys.
@db.table 'rt_tris'
export interface RtTri {
    @meta.id
    @db.column.collate 'nocase'
    code: string

    @db.index.unique 'rt_tris_alias'
    alias: string

    @db.index.unique 'rt_tris_email'
    email: string
}
