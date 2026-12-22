// Sealed fields (`@db.writeOnly`) inside an array or a `@db.json` value: no
// read answers one field of such a value.

@db.table 'sv_owners'
export interface SvOwner {
    @meta.id
    id: number

    name: string

    @db.rel.from
    accounts?: SvAccount[]
}

@db.table 'sv_accounts'
export interface SvAccount {
    @meta.id
    id: number

    title: string

    items: {
        name: string
        @db.writeOnly
        key?: string
    }[]

    @db.json
    cfg?: {
        theme: string
        @db.writeOnly
        token?: string
    }

    profile: {
        city: string
        codes: {
            label: string
            @db.writeOnly
            code?: string
        }[]
    }

    notes: {
        text: string
    }[]

    @db.encrypted
    bank?: {
        iban: string
        @db.writeOnly
        pin?: string
    }

    @db.rel.FK
    ownerId?: SvOwner.id

    @db.rel.to
    owner?: SvOwner
}

@db.view 'sv_part_items'
@db.view.for SvAccount
export interface SvPartItems {
    id: SvAccount.id

    items: {
        name: string
    }[]
}

@db.view 'sv_part_cfg'
@db.view.for SvAccount
export interface SvPartCfg {
    id: SvAccount.id

    @db.json
    cfg?: {
        theme: string
    }
}

@db.view 'sv_part_codes'
@db.view.for SvAccount
export interface SvPartCodes {
    id: SvAccount.id

    profile: {
        codes: {
            label: string
        }[]
    }
}

@db.view 'sv_part_bank'
@db.view.for SvAccount
export interface SvPartBank {
    id: SvAccount.id

    bank?: {
        iban: string
    }
}

@db.view 'sv_max_items'
@db.view.for SvAccount
export interface SvMaxItems {
    title: SvAccount.title

    @db.agg.max 'items'
    top: {
        name: string
        key?: string
    }[]
}

// The array and the JSON column left out; an array without a sealed field may
// be declared in part
@db.view 'sv_without'
@db.view.for SvAccount
export interface SvWithout {
    id: SvAccount.id

    profile: {
        city: string
    }

    notes: {
        text: string
    }[]
}

// The sealed fields declared again, untyped
@db.view 'sv_again'
@db.view.for SvAccount
export interface SvAgain {
    @meta.id
    id: SvAccount.id

    items: {
        name: string
        key?: string
    }[]

    @db.json
    cfg?: {
        theme: string
        token?: string
    }
}

@db.view 'sv_whole'
@db.view.for SvAccount
export interface SvWhole {
    @meta.id
    id: SvAccount.id

    items: SvAccount.items

    @db.json
    cfg?: SvAccount.cfg
}
