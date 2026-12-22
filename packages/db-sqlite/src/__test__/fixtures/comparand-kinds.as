// One field per kind a comparand is converted for.
@db.table 'ck_items'
export interface CkItem {
    @meta.id
    id: number

    code: string

    kind: 'a' | 'b' | '5'

    active: boolean

    note?: string

    at: number.timestamp

    n: number

    big: long

    either?: string | number
}

// `@db.column` names that are other fields' names: a chain and a swap
@db.table 'ck_chain'
export interface CkChain {
    @meta.id
    id: number

    @db.column 'headline'
    title: string

    @db.column 'title'
    name: string

    plain: string
}

@db.table 'ck_swap'
export interface CkSwap {
    @meta.id
    id: number

    @db.column 'b'
    a: string

    @db.column 'a'
    b: string
}

// Relations over a composite key
@db.table 'ck_parents'
export interface CkParent {
    @meta.id
    x: number

    @meta.id
    y: number

    @db.rel.from 'pair'
    children: CkChild[]
}

@db.table 'ck_children'
export interface CkChild {
    @meta.id
    id: number

    @db.rel.FK 'pair'
    px: CkParent.x

    @db.rel.FK 'pair'
    py: CkParent.y

    @db.rel.to 'pair'
    parent?: CkParent
}
