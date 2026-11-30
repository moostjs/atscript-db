// A table's read model over HTTP (writable-view.spec.ts, since 0.1.205): a
// `@db.view.writable` view served by AsDbController reads through the view
// and writes to its `@db.view.for` table.

@db.table 'wv_users'
export interface WvUser {
    @meta.id
    id: number

    name: string
}

@db.table 'wv_tickets'
export interface WvTicket {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'wv_ticket_code'
    code: string

    @meta.label 'Title'
    @expect.maxLength 200
    title: string

    @meta.label 'Owner'
    @db.rel.FK
    ownerId?: WvUser.id

    @db.rel.to
    owner?: WvUser

    estimate: number

    @db.default 0
    spent: number

    @db.column.version
    version: number.int

    @db.rel.from
    @db.rel.filterable
    comments?: WvComment[]
}

@db.table 'wv_comments'
export interface WvComment {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    ticketId: WvTicket.id

    body: string
}

@db.view 'wv_ticket_rows'
@db.view.for WvTicket
@db.view.joins WvUser, `WvUser.id = WvTicket.ownerId`, 'left'
@db.view.writable
export interface WvTicketRow extends WvTicket {
    @meta.label 'Owner name'
    ownerName?: WvUser.name

    @meta.label 'Remaining (h)'
    @db.compute `estimate - spent`
    remaining: number

    @meta.label 'Unread'
    @db.compute.host 'id'
    unread?: number.int
}

// Not marked: a read-only view of the same table
@db.view 'wv_plain_rows'
@db.view.for WvTicket
export interface WvPlainRows extends WvTicket {}

// Marked, but its join is on a non-unique column: a ticket could appear once
// per namesake user (the compiler checks the structure, boot the exact rule)
@db.view 'wv_by_title'
@db.view.for WvTicket
@db.view.joins WvUser, `WvUser.name = WvTicket.title`, 'left'
@db.view.writable
export interface WvByTitle extends WvTicket {
    namesake?: WvUser.id
}
