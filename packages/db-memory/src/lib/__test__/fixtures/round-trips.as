// deleteOne by an id that fits the primary key AND a unique index
// (round-trips.spec.ts). Since 0.1.216.

// A text key beside a text unique key: "abc" can name two rows.
@db.table 'rt_users'
export interface RtUser {
    @meta.id
    id: string

    @db.index.unique 'rt_users_email'
    email: string

    tenant: string
}

// A parent the core cascades into (memory has no native foreign keys).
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
