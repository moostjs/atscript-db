// Schema sync of geo indexes and vector fields (geo.spec.ts,
// geo-vector-sync.live.spec.ts): a spatial index needs a primary key of at
// most 895 bytes (12016); a vector has no empty value to fill in.

// Two text key parts, NVARCHAR(255) each: 1,020 bytes, no spatial index.
@db.table 'gv_wide_keys'
export interface GvWideKey {
    @meta.id
    tenant: string

    @meta.id
    code: string

    @db.index.geo
    geo?: db.geoPoint
}

// 448 characters: 896 bytes, no spatial index.
@db.table 'gv_long_keys'
export interface GvLongKey {
    @meta.id
    @expect.maxLength 448
    code: string

    @db.index.geo
    geo?: db.geoPoint
}

// 443 characters and an INT: 890 bytes, a spatial index.
@db.table 'gv_fit_keys'
export interface GvFitKey {
    @meta.id
    @expect.maxLength 443
    code: string

    @meta.id
    no: number.int

    @db.index.geo
    geo?: db.geoPoint
}

// A key that grows past 895 bytes: the spatial index lifted with it is not
// put back, the rows stay.
@db.table 'gv_grow_keys'
export interface GvGrowKeyV1 {
    @meta.id
    @expect.maxLength 100
    code: string

    @db.index.geo
    geo?: db.geoPoint
}

@db.table 'gv_grow_keys'
export interface GvGrowKeyV2 {
    @meta.id
    @expect.maxLength 450
    code: string

    @db.index.geo
    geo?: db.geoPoint
}

// A point column of another type (@db.mssql.type): no spatial index, no warning.
@db.table 'gv_text_points'
export interface GvTextPoint {
    @meta.id
    id: number.int

    @db.mssql.type 'NVARCHAR(MAX)'
    @db.index.geo
    geo?: db.geoPoint
}

// A recreate table with a required vector: the copy keeps the vectors as
// they are (no fallback).
@db.table 'gv_vec_recreates'
@db.sync.method 'recreate'
export interface GvVecRecreateV1 {
    @meta.id
    id: string

    title: string

    @db.search.vector 2, "cosine"
    embedding: number[]
}

// title: NVARCHAR(MAX) → NVARCHAR(100), a type change that recreates
@db.table 'gv_vec_recreates'
@db.sync.method 'recreate'
export interface GvVecRecreateV2 {
    @meta.id
    id: string

    @expect.maxLength 100
    title: string

    @db.search.vector 2, "cosine"
    embedding: number[]
}

// An optional vector made required.
@db.table 'gv_vec_reqs'
export interface GvVecOptional {
    @meta.id
    id: string

    @db.search.vector 2, "euclidean"
    embedding?: number[]
}

@db.table 'gv_vec_reqs'
export interface GvVecRequired {
    @meta.id
    id: string

    @db.search.vector 2, "euclidean"
    embedding: number[]
}

// A required vector added.
@db.table 'gv_vec_adds'
export interface GvVecBase {
    @meta.id
    id: string

    title: string
}

@db.table 'gv_vec_adds'
export interface GvVecAdded {
    @meta.id
    id: string

    title: string

    @db.search.vector 2, "euclidean"
    embedding: number[]
}
