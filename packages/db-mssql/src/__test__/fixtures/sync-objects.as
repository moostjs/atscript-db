// objects.live.spec.ts and fk-sync.live.spec.ts: tables by name, foreign-key
// cycles, foreign keys added, retargeted and changed on live tables.

@db.table 'ob_a'
export interface ObA {
    @meta.id
    id: number

    @db.rel.FK
    bId?: ObB.id
}

@db.table 'ob_b'
export interface ObB {
    @meta.id
    id: number

    @db.rel.FK
    aId?: ObA.id
}

@db.table 'ob_keep'
export interface ObKeep {
    @meta.id
    id: number

    name?: string
}

// fk-sync: a parent with a unique code, a child that gains, retargets and
// changes its foreign key
@db.table 'fk_parents'
export interface FkParent {
    @meta.id
    id: number

    @expect.maxLength 20
    @db.index.unique 'fk_code_uq'
    code: string
}

@db.table 'fk_children'
export interface FkChildNoFk {
    @meta.id
    id: number

    parentId?: number

    @expect.maxLength 20
    parentCode?: string
}

@db.table 'fk_children'
export interface FkChild {
    @meta.id
    id: number

    @db.rel.FK
    parentId?: FkParent.id

    @expect.maxLength 20
    parentCode?: string
}

@db.table 'fk_children'
export interface FkChildByCode {
    @meta.id
    id: number

    parentId?: number

    @db.rel.FK
    parentCode?: FkParent.code
}

@db.table 'fk_children'
export interface FkChildCascade {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    parentId?: FkParent.id

    @expect.maxLength 20
    parentCode?: string
}
