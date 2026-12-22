// Views that declare part of a nested object of their sources.

export interface VnSlim {
    city: string
    pin: string
}

@db.table 'vn_accounts'
export interface VnAccount {
    @meta.id
    id: number

    profile: {
        city: string
        @db.writeOnly
        pin: string
        address?: {
            zip: string
            street: string
        }
        labels: string[]
    }

    @db.json
    settings: {
        theme: string
        size: number
    }
}

// Shares `VnSlim` with the view below: nothing is sealed here
@db.table 'vn_plain'
export interface VnPlain {
    @meta.id
    id: number

    profile: VnSlim
}

@db.table 'vn_orders'
export interface VnOrder {
    @meta.id
    id: number

    amount: number

    @db.rel.FK
    accountId: VnAccount.id
}

@db.view 'vn_slim'
@db.view.for VnAccount
export interface VnSlimView {
    id: VnAccount.id

    profile: VnSlim
}

@db.view 'vn_over_slim'
@db.view.for VnSlimView
export interface VnOverSlim {
    id: VnSlimView.id

    profile: {
        city: string
    }
}

@db.view 'vn_joined'
@db.view.for VnOrder
@db.view.joins VnAccount, `VnAccount.id = VnOrder.accountId`, 'left'
@db.view.materialized
export interface VnJoined {
    id: VnOrder.id

    profile?: VnAccount.profile
}

@db.view 'vn_grouped'
@db.view.for VnAccount
export interface VnGrouped {
    profile: {
        address?: {
            zip: string
        }
        city: string
        labels: string[]
    }

    @db.agg.count
    n: number
}

@db.view 'vn_ignored'
@db.view.for VnAccount
export interface VnIgnored {
    id: VnAccount.id

    profile: {
        city: string
        @db.ignore
        pin: string
    }

    @db.json
    settings: {
        theme: string
    }
}
