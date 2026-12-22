// Projection views that declare part of a nested object of their entry table:
// the undeclared fields of that object are no part of the view.

@db.table 'nv_accounts'
export interface NvAccount {
    @meta.id
    id: number

    title: string

    profile: {
        city: string
        @db.writeOnly
        pin: string
        @db.encrypted
        secret?: string
        note?: string
        address?: {
            zip: string
            street: string
        }
    }

    extra?: {
        kept?: string
        hidden?: string
    }

    @db.json
    settings?: {
        theme: string
        size?: number
    }

    tags: {
        name: string
        rank?: number
    }[]
}

@db.view 'nv_cities'
@db.view.for NvAccount
export interface NvCity {
    @meta.id
    id: NvAccount.id

    title: NvAccount.title

    profile: {
        city: string
        address?: {
            zip: string
        }
    }

    extra?: {
        kept?: string
    }
}

// The sealed leaves declared again, untyped
@db.view 'nv_sealed'
@db.view.for NvAccount
export interface NvSealed {
    id: NvAccount.id

    profile: {
        city: string
        pin: string
        secret?: string
    }
}

// Every stored field of the object: nothing to narrow
@db.view 'nv_whole'
@db.view.for NvAccount
export interface NvWhole {
    id: NvAccount.id

    profile: NvAccount.profile

    settings?: NvAccount.settings

    tags: NvAccount.tags
}

// Part of an object as a group key: rows that differ outside it are one group
@db.view 'nv_grouped'
@db.view.for NvAccount
export interface NvGrouped {
    extra?: {
        kept?: string
    }

    @db.agg.count
    n: number
}
