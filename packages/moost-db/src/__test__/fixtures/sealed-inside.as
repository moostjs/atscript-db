// Fixture for sealed-inside.spec.ts: write-only leaves inside an object, an
// array and a JSON value, read as the bound table, through a relation and
// through views.

@db.table 'si_owners'
export interface SiOwner {
    @meta.id
    id: number

    name: string

    @db.rel.from
    @db.rel.filterable
    accts?: SiAcct[]

    @db.rel.from
    badges?: SiBadge[]
}

@db.table 'si_accts'
export interface SiAcct {
    @meta.id
    id: number

    title: string

    profile?: {
        city: string

        note?: string

        @db.writeOnly
        pin?: string
    }

    settings: {
        color?: string

        @db.writeOnly
        token?: string
    }

    vault?: {
        note?: string

        @db.writeOnly
        pin?: string
    } | null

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

    @db.json
    pref?: {
        lang: string

        zone?: string
    }

    @db.rel.FK
    ownerId?: SiOwner.id

    @db.rel.to
    owner?: SiOwner
}

// No write-only leaf: a role hides one.
@db.table 'si_badges'
export interface SiBadge {
    @meta.id
    id: number

    badge?: {
        code?: string

        color?: string
    } | null

    @db.rel.FK
    ownerId?: SiOwner.id
}

// Does not declare the write-only leaf of the array it takes whole.
@db.view 'si_part'
@db.view.for SiAcct
export interface SiPart {
    @meta.id
    id: SiAcct.id

    items: { name: string }[]
}

// Declares the write-only leaves without the annotation.
@db.view 'si_declared'
@db.view.for SiAcct
export interface SiDeclared {
    @meta.id
    id: SiAcct.id

    title: SiAcct.title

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
