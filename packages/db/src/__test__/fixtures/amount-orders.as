@db.table "multi_currency_orders"
export interface MultiCurrencyOrder {
    @meta.id
    @db.default.increment
    id: number

    @db.column.dimension
    status: string

    @db.column.dimension
    currency: db.currencyCode

    @db.column.measure
    @db.amount.currency.ref 'currency'
    amount: decimal

    name: string
}

@db.table "single_currency_orders"
export interface SingleCurrencyOrder {
    @meta.id
    @db.default.increment
    id: number

    @db.column.dimension
    status: string

    @db.column.measure
    @db.amount.currency 'EUR'
    amount: decimal
}

export interface CurrencyOrderBase {
    @meta.id
    @db.default.increment
    id: number

    @db.column.dimension
    currency: db.currencyCode
}

@db.table "inherited_currency_orders"
export interface InheritedCurrencyOrder extends CurrencyOrderBase {
    @db.column.dimension
    status: string

    @db.column.measure
    @db.amount.currency.ref 'currency'
    amount: decimal
}

@db.table "nested_currency_orders"
export interface NestedCurrencyOrder {
    @meta.id
    id: number

    price: {
        currency: db.currencyCode

        @db.amount.currency.ref 'currency'
        amount: decimal
    }
}

@db.table "minor_orders"
export interface MinorOrder {
    @meta.id
    @db.default.increment
    id: number

    @db.column.dimension
    status: string

    @db.column.dimension
    currency: 'EUR' | 'JPY' | 'KWD'

    @db.column.measure
    @db.amount.minor.ref 'currency'
    total: long

    @db.amount.minor 'EUR'
    shipping?: number.int | null

    @db.amount.minor 'MILES', 0
    miles: number.int
}

@db.view "minor_order_list"
@db.view.for MinorOrder
export interface MinorOrderList {
    id: MinorOrder.id
    currency: MinorOrder.currency
    shipping: MinorOrder.shipping

    @db.amount.minor.ref 'currency'
    total: MinorOrder.total
}
