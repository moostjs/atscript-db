// Relations of a collection without a primary key (keyless-relations-server.spec.ts)
@db.table 'kr_owners'
export interface KrOwner {
    @meta.id
    id: number

    name: string
}

@db.table 'kr_events'
export interface KrEvent {
    at: number

    @db.rel.FK
    ownerId?: KrOwner.id

    @db.rel.to
    owner?: KrOwner
}
