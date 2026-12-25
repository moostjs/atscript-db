// Rule 22: a foreign key to a unique field that may be empty. The target
// table's name sorts first, so with no foreign key between them it syncs
// before the source.

@db.table 'r22_a_targets'
export interface R22Target {
    @meta.id
    id: number.int

    @db.index.unique 'r22_code'
    code?: string
}

// The source pointing at the target's code
@db.table 'r22_b_sources'
export interface R22Source {
    @meta.id
    id: number.int

    @db.rel.FK
    targetCode?: R22Target.code
}

// The same source without the foreign key (the same column type)
@db.table 'r22_b_sources'
export interface R22SourceFree {
    @meta.id
    id: number.int

    @expect.maxLength 255
    targetCode?: string
}

// The target with its unique index renamed, and the source pointing at it
@db.table 'r22_a_targets'
export interface R22TargetRenamed {
    @meta.id
    id: number.int

    @db.index.unique 'r22_code2'
    code?: string
}

@db.table 'r22_b_sources'
export interface R22SourceR {
    @meta.id
    id: number.int

    @db.rel.FK
    targetCode?: R22TargetRenamed.code
}

// Self-references to a unique field that may be empty, and to one always filled
@db.table 'r22_c_cats'
export interface R22Cat {
    @meta.id
    id: number.int

    @db.index.unique 'r22_cat_slug'
    slug?: string

    @db.rel.FK
    parentSlug?: R22Cat.slug
}

@db.table 'r22_d_cats'
export interface R22CatReq {
    @meta.id
    id: number.int

    @db.index.unique 'r22_catreq_slug'
    slug: string

    @db.rel.FK
    parentSlug?: R22CatReq.slug
}

// A required unique field a foreign key points at; then optional, without the foreign key
@db.table 'r22_e_reqs'
export interface R22Req {
    @meta.id
    id: number.int

    @db.index.unique 'r22_req_code'
    code: string
}

@db.table 'r22_e_reqs'
export interface R22ReqOpt {
    @meta.id
    id: number.int

    @db.index.unique 'r22_req_code'
    code?: string
}

@db.table 'r22_f_kids'
export interface R22Kid {
    @meta.id
    id: number.int

    @db.rel.FK
    reqCode?: R22Req.code
}

@db.table 'r22_f_kids'
export interface R22KidFree {
    @meta.id
    id: number.int

    @expect.maxLength 255
    reqCode?: string
}
