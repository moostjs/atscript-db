// Fixture for encrypted-patch.spec.ts: arrays and numbers inside encrypted
// objects — on the row, nested in a plain object, and in a related row.

export interface EpCard {
    number: string

    until?: string

    uses?: number

    limits: number[]

    extra?: {
        [*]: string
    }
}

@db.table 'ep_wallets'
@db.depth.limit 2
export interface EpWallet {
    @meta.id
    id: number

    name?: string

    marks?: number[]

    @db.encrypted
    card?: EpCard

    @db.encrypted
    pins?: number[]

    @db.patch.strategy 'merge'
    profile?: {
        note?: string

        @db.encrypted
        card?: EpCard
    }

    @db.rel.from
    owned?: EpOwned[]
}

@db.table 'ep_owned'
export interface EpOwned {
    @meta.id
    id: number

    @db.rel.FK
    walletId?: EpWallet.id

    @db.rel.to
    wallet?: EpWallet

    @db.encrypted
    card?: EpCard
}
