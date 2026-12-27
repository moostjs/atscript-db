@db.table 'accounts'
export interface AccountTable {
    @meta.id
    @db.default.increment
    id: number

    @db.column.collate 'nocase'
    nickname: string

    email: string
}

@db.view 'account_counts'
@db.view.for AccountTable
export interface AccountCount {
    @db.agg.countDistinct 'nickname'
    names: number

    @db.agg.countDistinct 'nickname', `email != 'x'`
    known: number

    @db.agg.countDistinct 'email', `email != 'x'`
    emails: number
}
