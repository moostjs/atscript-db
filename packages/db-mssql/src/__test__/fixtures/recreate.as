// recreate.live.spec.ts: `@db.sync.method 'recreate'` rebuilds the table
// under a temporary name and swaps it in, in one transaction.

@db.table 'rc_projects'
export interface RcProjectV1 {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.default 'active'
    status: string

    priority?: number
}

@db.table 'rc_tasks'
export interface RcTaskV1 {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    projectId?: RcProjectV1.id
}

// priority: a float becomes text
@db.table 'rc_projects'
@db.sync.method 'recreate'
export interface RcProjectV2 {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.default 'active'
    status: string

    priority?: string
}

@db.table 'rc_tasks'
export interface RcTaskV2 {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    projectId?: RcProjectV2.id
}

// title: text that does not convert to a number
@db.table 'rc_projects'
@db.sync.method 'recreate'
export interface RcProjectV3 {
    @meta.id
    @db.default.increment
    id: number

    title: number

    @db.default 'active'
    status: string

    priority?: string
}

@db.table 'rc_tasks'
export interface RcTaskV3 {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    projectId?: RcProjectV3.id
}

// a self-reference: left out of the new table, added after by syncForeignKeys
@db.table 'rc_nodes'
@db.sync.method 'recreate'
export interface RcNode {
    @meta.id
    id: number.int

    @db.rel.FK
    parentId?: RcNode.id

    label?: string
}
