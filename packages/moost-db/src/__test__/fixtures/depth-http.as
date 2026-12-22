// Fixtures for depth-exceeded-http.spec.ts (since 0.1.199): nested writes
// refused with DEPTH_EXCEEDED over HTTP — past the call's `maxDepth` (3 for
// a controller write) and past `@db.depth.limit` on a `@db.rel.via` relation.

// A tree the gate admits five levels deep: the runtime cap refuses level four.
@db.table 'dh_nodes'
@db.depth.limit 5
export interface DhNode {
    @meta.id
    @db.default.increment
    id: number

    label: string

    @db.rel.FK 'up'
    parentId?: DhNode.id

    @db.rel.to 'up'
    parent?: DhNode

    @db.rel.from 'up'
    children?: DhNode[]
}

@db.table 'dh_tags'
export interface DhTag {
    @meta.id
    @db.default.increment
    id: number

    label: string
}

// No @db.depth.limit: links by key only.
@db.table 'dh_tasks'
export interface DhTask {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.via DhTaskTag
    tags?: DhTag[]
}

@db.table 'dh_task_tags'
export interface DhTaskTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    taskId: DhTask.id

    @db.rel.FK
    tagId: DhTag.id
}

// A forward reference: without @db.depth.limit no client may write the task.
@db.table 'dh_notes'
export interface DhNote {
    @meta.id
    @db.default.increment
    id: number

    text: string

    @db.rel.FK
    taskId?: DhTask.id

    @db.rel.to
    task?: DhTask
}

// Opted in: one level.
@db.table 'dh_open_notes'
@db.depth.limit 1
export interface DhOpenNote {
    @meta.id
    @db.default.increment
    id: number

    text: string

    @db.rel.FK
    taskId?: DhTask.id

    @db.rel.to
    task?: DhTask
}
