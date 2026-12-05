// deleteOne by an id that fits the primary key AND a unique index
// (round-trips.spec.ts). Since 0.1.216.

// A text key beside a text unique key: "abc" can name two rows.
@db.table 'rt_users'
export interface RtUser {
    @meta.id
    id: string

    @db.index.unique 'rt_users_email'
    email: string
}

// A `string.uuid` key: an id that is no uuid cannot be one of its keys.
@db.table 'rt_accounts'
export interface RtAccount {
    @meta.id
    id: string.uuid

    @db.index.unique 'rt_accounts_email'
    email: string
}
