import { User } from './restrict-user'

// Keys whose delete the database refuses while a child exists — SQL Server
// creates every key NO ACTION (fk-existence-integrity.spec.ts).

// A key without an onDelete action
@db.table 'rr_invoices'
export interface RrInvoice {
    @meta.id
    id: number

    @db.rel.FK
    ownerId: User.id
}

// A noAction key
@db.table 'rr_badges'
export interface RrBadge {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'noAction'
    ownerId: User.id
}

// Goes with its sender (cascade), keeps its recipient (no action)
@db.table 'rr_messages'
export interface RrMessage {
    @meta.id
    id: number

    @db.rel.FK 'sender'
    @db.rel.onDelete 'cascade'
    senderId: User.id

    @db.rel.FK 'recipient'
    recipientId: User.id
}

// A reply keeps the note it answers (no action); its reactions go with it (cascade)
@db.table 'rr_notes'
export interface RrNote {
    @meta.id
    id: number

    thread: number

    @db.rel.FK
    replyTo?: RrNote.id
}

@db.table 'rr_reactions'
export interface RrReaction {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    noteId: RrNote.id
}
