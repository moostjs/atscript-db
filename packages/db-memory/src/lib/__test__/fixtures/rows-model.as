@db.table 'rm_products'
export interface RmProduct {
    @meta.id
    id: number

    name: string

    status: 'new' | 'old'

    price: decimal

    big: long

    stock?: number.int

    weight?: number

    active: boolean

    @normalize.lowercase
    code: string

    address?: {
        city: string
        zip?: string
    }

    tags: string[]

    createdAt: number.timestamp

    @db.sort.nulls 'last'
    rank?: number
}
