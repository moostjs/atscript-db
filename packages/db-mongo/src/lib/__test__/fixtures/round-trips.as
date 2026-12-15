// Round trips per call (round-trips-server.spec.ts): deleteOne by an id that
// fits the primary key AND a unique index, the one-row ignore-insert, the row
// patches of bulkUpdate.

// A text `_id` beside a text unique key: "abc" can name two documents.
@db.table 'rt_users'
@db.mongo.collection
export interface RtUser {
    @meta.id
    _id: string

    @db.index.unique 'rt_users_email'
    email: string

    tenant: string
}

// A parent the core cascades into (MongoDB has no native foreign keys).
@db.table 'rt_orgs'
@db.mongo.collection
export interface RtOrg {
    @meta.id
    _id: string

    @db.index.unique 'rt_orgs_code'
    code: string

    @db.rel.from
    members?: RtMember[]
}

@db.table 'rt_members'
@db.mongo.collection
export interface RtMember {
    @meta.id
    _id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    orgId: RtOrg._id

    @db.rel.to
    org?: RtOrg

    role?: string
}

// A unique value compared case-insensitively (a collated unique index).
@db.table 'rt_handles'
@db.mongo.collection
export interface RtHandle {
    @meta.id
    _id: string

    @db.column.collate 'nocase'
    @db.index.unique 'rt_handles_handle'
    handle: string
}

// Versioned rows with a unique value, patched in bulk.
@db.table 'rt_counters'
@db.mongo.collection
export interface RtCounter {
    @meta.id
    _id: string

    @db.index.unique 'rt_counters_code'
    code: string

    n: number

    @db.column.version
    version: number.int
}
