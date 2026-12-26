// The models of docs/api/row-owner.md, and the invoices before they had an owner.
@db.table 'tenants'
export interface Tenant {
    @meta.id
    id: string

    name: string
}

@db.table 'invoices'
export interface InvoiceBefore {
    @meta.id
    id: string

    number: number.int

    state: string
}

@db.table 'invoices'
@db.table.ownedBy 'tenantId'
export interface Invoice {
    @meta.id
    id: string

    @db.rel.FK
    @db.index.unique 'tenant_number'
    tenantId: Tenant.id

    @db.index.unique 'tenant_number'
    number: number.int

    state: string
}
