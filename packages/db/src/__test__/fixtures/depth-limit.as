// Fixture for @db.depth.limit annotation — success/failure cases are
// exercised by packages/db/src/__test__/depth-limit-enforcement.spec.ts.
//
// Each annotated parent has its own child chain (FKs point back at the
// matching parent) so the fixture compiles without cross-parent FK conflicts.

@db.table 'deep_zero'
@db.depth.limit 0
export interface DeepZero {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.from
    children?: DeepZeroChild[]
}

@db.table 'deep_zero_child'
export interface DeepZeroChild {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.FK
    parentId: DeepZero.id

    @db.rel.to
    parent?: DeepZero
}

@db.table 'deep_two'
@db.depth.limit 2
export interface DeepTwo {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.from
    children?: DeepTwoChild[]
}

@db.table 'deep_two_child'
export interface DeepTwoChild {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.FK
    parentId: DeepTwo.id

    @db.rel.to
    parent?: DeepTwo

    @db.rel.from
    grandchildren?: DeepTwoGrandchild[]
}

@db.table 'deep_two_grandchild'
export interface DeepTwoGrandchild {
    @meta.id
    @db.default.increment
    id: number

    label: string

    @db.rel.FK
    childId: DeepTwoChild.id

    @db.rel.to
    child?: DeepTwoChild

    @db.rel.from
    greatgrandchildren?: DeepTwoGreatGrandchild[]
}

@db.table 'deep_two_great_grandchild'
export interface DeepTwoGreatGrandchild {
    @meta.id
    @db.default.increment
    id: number

    tag: string

    @db.rel.FK
    grandchildId: DeepTwoGrandchild.id

    @db.rel.to
    grandchild?: DeepTwoGrandchild
}

@db.table 'implicit_default'
export interface ImplicitDefault {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.from
    children?: ImplicitDefaultChild[]
}

@db.table 'implicit_default_child'
export interface ImplicitDefaultChild {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.FK
    parentId: ImplicitDefault.id

    @db.rel.to
    parent?: ImplicitDefault
}

// Self-referencing tree: a FROM chain of any depth reaches the same table.
@db.table 'deep_tree'
@db.depth.limit 2
export interface DeepTree {
    @meta.id
    @db.default.increment
    id: number

    label: string

    @db.rel.FK 'up'
    parentId?: DeepTree.id

    @db.rel.to 'up'
    parent?: DeepTree

    @db.rel.from 'up'
    children?: DeepTree[]
}

// M:N (since 0.1.199): an entry that creates or changes a target row is a
// level, an entry that only links an existing row by its key is not.
@db.table 'deep_tag'
export interface DeepTag {
    @meta.id
    @db.default.increment
    id: number

    label: string

    @db.rel.from
    notes?: DeepTagNote[]
}

@db.table 'deep_tag_note'
export interface DeepTagNote {
    @meta.id
    @db.default.increment
    id: number

    body: string

    @db.rel.FK
    tagId: DeepTag.id
}

// No @db.depth.limit: limit 0
@db.table 'deep_via'
export interface DeepVia {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.via DeepViaTag
    tags?: DeepTag[]
}

@db.table 'deep_via_tag'
export interface DeepViaTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    ownerId: DeepVia.id

    @db.rel.FK
    tagId: DeepTag.id
}

@db.table 'deep_via_one'
@db.depth.limit 1
export interface DeepViaOne {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.via DeepViaOneTag
    tags?: DeepTag[]

    @db.rel.from
    comments?: DeepViaOneComment[]
}

@db.table 'deep_via_one_tag'
export interface DeepViaOneTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    ownerId: DeepViaOne.id

    @db.rel.FK
    tagId: DeepTag.id
}

@db.table 'deep_via_one_comment'
export interface DeepViaOneComment {
    @meta.id
    @db.default.increment
    id: number

    body: string

    @db.rel.FK
    ownerId: DeepViaOne.id

    @db.rel.via DeepViaOneCommentTag
    tags?: DeepTag[]
}

@db.table 'deep_via_one_comment_tag'
export interface DeepViaOneCommentTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    commentId: DeepViaOneComment.id

    @db.rel.FK
    tagId: DeepTag.id
}
