// `long` and `decimal` over HTTP (long-http.spec.ts). Since 0.1.209.

@db.table 'lh_items'
export interface LhItem {
    @meta.id
    @db.default.increment
    id: long

    big?: long

    price?: decimal

    score?: number
}
