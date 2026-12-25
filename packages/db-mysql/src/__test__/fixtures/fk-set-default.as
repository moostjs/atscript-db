@db.table 'sd_users'
export interface SdUser {
    @meta.id
    id: number
}

@db.table 'sd_tickets'
export interface SdTicket {
    @meta.id
    id: number

    @db.default '1'
    @db.rel.FK
    @db.rel.onDelete 'setDefault'
    assigneeId: SdUser.id

    @db.default '1'
    @db.rel.FK 'by'
    @db.rel.onDelete 'cascade'
    @db.rel.onUpdate 'setDefault'
    reporterId: SdUser.id
}
