// Ids of type `mongo.objectId` in writes: array operators, a null key, and a
// required foreign key whose related row is written nested.
@db.table 'ow_jots'
@db.mongo.collection
@db.depth.limit 2
export interface OwJot {
    @meta.id
    _id: mongo.objectId

    @db.index.unique 'by_slug'
    slug: string

    text?: string

    parentId?: mongo.objectId

    seen?: mongo.objectId[]

    @expect.array.uniqueItems
    marks?: mongo.objectId[]

    parts?: {
        ref?: mongo.objectId
        refs?: mongo.objectId[]
    }
}

@db.table 'ow_labels'
@db.mongo.collection
@db.depth.limit 2
export interface OwLabel {
    @meta.id
    _id: mongo.objectId

    name: string

    @db.rel.FK
    jotId: OwJot._id

    @db.rel.to
    jot?: OwJot
}

@db.table 'ow_teams'
export interface OwTeam {
    @meta.id
    id: number

    name: string
}

// The same relation over a number key.
@db.table 'ow_members'
@db.depth.limit 2
export interface OwMember {
    @meta.id
    id: number

    @db.rel.FK
    teamId: OwTeam.id

    @db.rel.to
    team?: OwTeam
}

@db.table 'ow_gauges'
@db.mongo.collection
export interface OwGauge {
    @meta.id
    _id: number

    @db.index.unique 'by_name'
    name: string
}
