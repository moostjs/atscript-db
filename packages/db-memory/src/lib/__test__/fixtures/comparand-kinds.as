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

    tags: string[]

    flags: boolean[]

    longs: long[]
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
