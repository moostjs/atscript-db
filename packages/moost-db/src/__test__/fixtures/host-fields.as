// `@db.compute.host` view fields over HTTP (host-fields*.spec.ts, since
// 0.1.205): the controller fills them through `computeHost`.

@db.table 'hf_tickets'
export interface HfTicket {
    @meta.id
    id: number

    title: string

    ownerId: number

    status: string

    @db.writeOnly
    secret: string
}

@db.view 'hf_ticket_rows'
@db.view.for HfTicket
export interface HfTicketRow extends HfTicket {
    @meta.label 'Unread'
    @db.compute.host
    unreadCount?: number.int

    @meta.label 'Owner'
    @db.compute.host 'ownerId'
    ownerName?: string
}

// No primary key: a read of host fields alone has no id to stand in.
@db.view 'hf_status_rows'
@db.view.for HfTicket
export interface HfStatusRow {
    status: HfTicket.status

    title: HfTicket.title

    @db.compute.host 'status'
    statusText?: string

    @db.compute.host
    note?: string
}

// The table's read model: an AsDbController reads it and writes HfTicket.
@db.view 'hf_ticket_model'
@db.view.for HfTicket
@db.view.writable
export interface HfTicketModel extends HfTicket {
    @meta.label 'Owner'
    @db.compute.host 'ownerId'
    ownerName?: string
}

// Object, nested-leaf and JSON-array inputs.
@db.table 'hf_nested'
export interface HfNested {
    @meta.id
    id: number

    title: string

    secret: {
        hash: string
        salt: string
    }

    contact: {
        phone: string
        email: string
    }

    @db.json
    items: {
        sku: string
        qty: number
    }[]
}

@db.view 'hf_nested_rows'
@db.view.for HfNested
export interface HfNestedRow extends HfNested {
    @db.compute.host 'secret'
    secretDigest?: string

    @db.compute.host 'contact'
    contactDigest?: string

    @db.compute.host 'contact.phone'
    phoneDigest?: string

    @db.compute.host 'items'
    itemsDigest?: string

    @db.compute.host 'title'
    titleCard?: {
        text: string
    }
}

// A currency that is a host input, at the top and next to a nested amount.
@db.table 'hf_priced'
export interface HfPriced {
    @meta.id
    id: number

    currency: string

    @db.amount.currency.ref 'currency'
    total: decimal

    price: {
        currency: string

        @db.amount.currency.ref 'currency'
        amount: decimal
    }
}

@db.view 'hf_priced_rows'
@db.view.for HfPriced
export interface HfPricedRow extends HfPriced {
    @db.compute.host 'currency'
    @db.compute.host 'price.currency'
    symbols?: string

    @db.compute.host 'total'
    totalText?: string
}
