@db.table 'off_products'
@db.http.path '/products'
@db.http.offline 'all'
export interface OffProduct {
    @meta.id
    id: number

    @db.column.searchable
    name: string

    price: number
}

@db.table 'off_customers'
@db.http.path '/customers'
export interface OffCustomer {
    @meta.id
    id: number

    name: string
}

@db.table 'off_orders'
@db.http.path '/orders'
@db.http.offline
export interface OffOrder {
    @meta.id
    id: number

    status: string

    @db.rel.FK
    productId?: OffProduct.id

    @db.rel.to
    product?: OffProduct

    @db.rel.FK
    customerId?: OffCustomer.id

    @db.rel.to
    customer?: OffCustomer

    @db.rel.via OffOrderTag
    tags: OffTag[]
}

@db.table 'off_tags'
@db.http.offline
export interface OffTag {
    @meta.id
    id: number

    name: string
}

@db.table 'off_order_tags'
export interface OffOrderTag {
    @meta.id
    id: number

    @db.rel.FK
    orderId: OffOrder.id

    @db.rel.to
    order: OffOrder

    @db.rel.FK
    tagId: OffTag.id

    @db.rel.to
    tag: OffTag
}

@db.http.path '/countries'
@db.http.offline 'all'
export interface OffCountry {
    @meta.id
    code: string

    name: string
}
