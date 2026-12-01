// `long` and exact `decimal` columns (exact-kinds.spec.ts, *exact-kinds.live.spec.ts) —
// the same fixture, data and expectations on every SQL adapter. Since 0.1.209.

@db.table 'xk_accounts'
export interface XkAccount {
    @meta.id
    @db.default.increment
    id: long

    big: long

    @db.index.unique 'xk_accounts_code'
    code?: long

    @db.column.precision 30, 2
    amount?: decimal

    @db.column.precision 10, 2
    price?: decimal

    score: number

    hits: number.int

    @db.default.now
    createdAt?: number.timestamp

    active: boolean

    grp: string

    @db.rel.from
    entries?: XkEntry[]
}

@db.table 'xk_entries'
export interface XkEntry {
    @meta.id
    @db.default.increment
    id: long

    @db.rel.FK
    accountId: XkAccount.id

    @db.rel.to
    account?: XkAccount

    qty: long
}

@db.view 'xk_group_totals'
@db.view.for XkAccount
export interface XkGroupTotals {
    grp: XkAccount.grp

    @db.agg.sum 'big'
    total?: long

    @db.agg.avg 'big'
    mean?: decimal

    @db.agg.max 'big'
    top?: long

    @db.agg.count
    n: number

    @db.agg.sum 'score'
    scoreSum?: number
}

@db.view 'xk_entry_list'
@db.view.for XkEntry
@db.view.joins XkAccount, `XkAccount.id = XkEntry.accountId`
export interface XkEntryList {
    id: XkEntry.id
    qty: XkEntry.qty
    big: XkAccount.big
    score: XkAccount.score
}

// Schema sync: a JS-number int64 becoming a `long`, a decimal changing its precision
@db.table 'xk_retype'
export interface XkRetypeV1 {
    @meta.id
    id: number

    v: number.int.int64

    @db.column.precision 10, 2
    d: decimal
}

@db.table 'xk_retype'
@db.sync.method 'recreate'
export interface XkRetypeV2 {
    @meta.id
    id: number

    v: long

    @db.column.precision 30, 4
    d: decimal
}

// No long column: no bigint reads, no read formatter on its number fields
@db.table 'xk_plain'
export interface XkPlain {
    @meta.id
    id: number

    score: number

    @db.column.precision 10, 2
    fixed?: number
}

// A view over plain number columns: only the NUMERIC / DECIMAL-stored one reads as text
@db.view 'xk_plain_view'
@db.view.for XkPlain
export interface XkPlainView {
    id: XkPlain.id

    score: XkPlain.score

    fixed?: XkPlain.fixed
}
