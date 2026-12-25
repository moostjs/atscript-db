// Fixture for capped-server.spec.ts: a capped collection, its parent and a child.
@db.table 'cp_devices'
export interface CpDevice {
    @meta.id
    id: number
}

@db.table 'cp_logs'
@db.depth.limit 1
@db.mongo.capped 100000
export interface CpLog {
    @meta.id
    id: number

    text: string

    @db.rel.FK
    deviceId?: CpDevice.id

    @db.rel.from
    notes?: CpNote[]
}

@db.table 'cp_notes'
export interface CpNote {
    @meta.id
    id: number

    @db.rel.FK
    logId: CpLog.id
}
