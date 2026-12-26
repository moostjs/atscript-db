@db.table 'ow_tenants'
export interface OwTenant {
    @meta.id
    @db.column.collate 'binary'
    id: string
    name: string

    @db.rel.from
    customers: OwCustomer[]

    @db.rel.from
    invoices: OwInvoice[]
}

@db.table 'ow_customers'
@db.table.ownedBy 'tenantId'
@db.depth.limit 3
export interface OwCustomer {
    @meta.id
    id: string

    @db.rel.FK
    @db.column 'tenant_id'
    @db.index.unique 'tenant_code'
    tenantId: OwTenant.id

    @db.index.unique 'tenant_code'
    code: string

    name: string

    @db.column.collate 'nocase'
    alias?: string

    @db.rel.to
    tenant?: OwTenant

    @db.rel.from
    invoices: OwInvoice[]
}

@db.table 'ow_invoices'
@db.table.ownedBy 'tenantId'
@db.depth.limit 3
export interface OwInvoice {
    @meta.id
    id: string

    @db.rel.FK
    @db.index.unique 'tenant_number'
    tenantId: OwTenant.id

    @db.index.unique 'tenant_number'
    number: number.int

    @db.rel.FK
    customerId?: OwCustomer.id

    state: string
    amount: number

    marks?: string[]

    @db.column.version
    version: number.int

    @db.rel.to
    @db.rel.filterable
    customer?: OwCustomer

    @db.rel.from
    lines: OwLine[]

    @db.rel.via OwInvoiceTag
    tags: OwTag[]
}

@db.table 'ow_lines'
@db.table.ownedBy 'tenantId'
export interface OwLine {
    @meta.id
    id: string

    @db.column.collate 'binary'
    tenantId: string

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    invoiceId: OwInvoice.id

    amount: number

    @db.rel.to
    invoice?: OwInvoice
}

@db.table 'ow_tags'
@db.table.ownedBy 'tenantId'
export interface OwTag {
    @meta.id
    @db.default.uuid
    id: string
    @db.column.collate 'binary'
    tenantId: string
    label: string
}

@db.table 'ow_invoice_tags'
@db.table.ownedBy 'tenantId'
export interface OwInvoiceTag {
    @meta.id
    @db.default.uuid
    id: string
    @db.column.collate 'binary'
    tenantId: string

    @db.rel.FK
    invoiceId: OwInvoice.id

    @db.rel.FK
    tagId: OwTag.id
}

// An owner of two fields
@db.table 'ow_books'
@db.table.ownedBy 'tenantId'
@db.table.ownedBy 'bookId'
export interface OwBook {
    @meta.id
    id: string
    @db.column.collate 'binary'
    tenantId: string
    bookId: number.int
    title: string

    @db.rel.FK
    invoiceId?: OwInvoice.id

    @db.rel.to
    invoice?: OwInvoice
}

// A key that holds the owner, and a foreign key to it
@db.table 'ow_parts'
@db.table.ownedBy 'tenantId'
export interface OwPart {
    @meta.id
    @db.column.collate 'binary'
    tenantId: string

    @meta.id
    no: number.int

    label: string
}

@db.table 'ow_uses'
@db.table.ownedBy 'tenantId'
export interface OwUse {
    @meta.id
    id: string

    @db.rel.FK 'part'
    tenantId: OwPart.tenantId

    @db.rel.FK 'part'
    partNo: OwPart.no

    @db.rel.to 'part'
    part?: OwPart
}

// Shows the owner under another name
@db.view 'ow_open'
@db.view.for OwInvoice
@db.view.filter `state = 'open'`
export interface OwOpen {
    @meta.id
    id: OwInvoice.id
    owner: OwInvoice.tenantId
    amount: OwInvoice.amount
}

// Does not show it
@db.view 'ow_amounts'
@db.view.for OwInvoice
export interface OwAmounts {
    @meta.id
    id: OwInvoice.id
    amount: OwInvoice.amount
}

// Joins an owned table without its owner
@db.view 'ow_loose'
@db.view.for OwInvoice
@db.view.joins OwCustomer, `OwCustomer.id = customerId`, 'left'
export interface OwLoose {
    @meta.id
    id: OwInvoice.id
    tenantId: OwInvoice.tenantId
    customerName?: OwCustomer.name
}

// … and with it
@db.view 'ow_tied'
@db.view.for OwInvoice
@db.view.joins OwCustomer, `OwCustomer.id = customerId and OwCustomer.tenantId = OwInvoice.tenantId`, 'left'
export interface OwTied {
    @meta.id
    id: OwInvoice.id
    tenantId: OwInvoice.tenantId
    customerName?: OwCustomer.name
}

// Vouches for the owner itself
@db.view 'ow_vouched'
@db.view.for OwInvoice
@db.view.joins OwCustomer, `OwCustomer.id = customerId`, 'left'
@db.table.ownedBy 'tenantId'
export interface OwVouched {
    @meta.id
    id: OwInvoice.id
    tenantId: OwInvoice.tenantId
    customerName?: OwCustomer.name
}

// A view over a view
@db.view 'ow_open_big'
@db.view.for OwOpen
@db.view.filter `amount > 100`
export interface OwOpenBig {
    @meta.id
    id: OwOpen.id
    whose: OwOpen.owner
    amount: OwOpen.amount
}

// Totals per owner
@db.view 'ow_totals'
@db.view.for OwInvoice
export interface OwTotals {
    tenantId: OwInvoice.tenantId
    state: OwInvoice.state

    @db.agg.sum 'amount'
    total: number
}

// The entry has no owner, a join has one
@db.view 'ow_tenant_invoices'
@db.view.for OwTenant
@db.view.joins OwInvoice, `OwInvoice.tenantId = OwTenant.id`
export interface OwTenantInvoices {
    id: OwTenant.id
    invoiceId: OwInvoice.id
}

// Has no owner itself, its rows lead to owned ones
@db.table 'ow_notes'
export interface OwNote {
    @meta.id
    id: string

    text: string

    @db.rel.FK
    invoiceId?: OwInvoice.id

    @db.rel.to
    invoice?: OwInvoice
}

@db.view 'ow_rows'
@db.view.for OwInvoice
@db.view.writable
export interface OwRows extends OwInvoice {
    @db.compute `amount / 2`
    half?: number
}
