// A table with TO / FROM / VIA relations, written with and without
// navigation data in the same call (nav-free-writes.spec.ts).
@db.table 'nf_parents'
@db.depth.limit 2
export interface NfParent {
    @meta.id
    id: number

    name?: string

    @db.rel.FK
    ownerId?: NfOwner.id

    @db.rel.to
    owner?: NfOwner

    @db.rel.from
    children?: NfChild[]

    @db.rel.via NfLink
    tags?: NfTag[]
}

@db.table 'nf_owners'
export interface NfOwner {
    @meta.id
    id: number

    name?: string
}

@db.table 'nf_children'
export interface NfChild {
    @meta.id
    id: number

    label?: string

    @db.rel.FK
    parentId?: NfParent.id
}

@db.table 'nf_tags'
export interface NfTag {
    @meta.id
    id: number

    title?: string
}

@db.table 'nf_links'
export interface NfLink {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    parentId: NfParent.id

    @db.rel.FK
    tagId: NfTag.id
}
