@db.table 'categories'
@db.http.path '/categories'
@db.http.offline 'all'
export interface Category {
    @meta.id
    id: number

    name: string

    @db.rel.FK
    parentId?: Category.id

    @db.rel.to
    parent?: Category
}

@db.table 'products'
@db.http.path '/products'
@db.http.offline 'all'
export interface Product {
    @meta.id
    id: number

    @db.column.searchable
    name: string

    @db.column.searchable
    code: number.int

    @db.amount.currency.ref 'currency'
    price: decimal

    currency: string

    @db.rel.FK
    categoryId?: Category.id

    @db.rel.to
    category?: Category

    @db.rel.FK 'maker'
    makerId?: Maker.id

    @db.rel.to 'maker'
    maker?: Maker

    @db.column.version
    version: number
}

@db.table 'makers'
@db.http.path '/makers'
export interface Maker {
    @meta.id
    id: number

    name: string
}
