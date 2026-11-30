// Schema sync recreates an unchanged managed view over a table whose sync step
// rebuilds it or retypes one of its columns — PostgreSQL refuses each under a
// dependent view, and sync never CASCADEs (view-cascade.live.spec.ts).
// The same table in four versions; `vcas_names` reads `id` and `name`,
// `vcas_qtys` reads `id` and `qty`.

@db.table 'vcas_items'
export interface VcasItemV1 {
    @meta.id
    id: number

    @expect.maxLength 20
    name: string

    qty: string
}

// `name` widened in place (VARCHAR(20) → VARCHAR(40)) — a column the view reads
@db.table 'vcas_items'
export interface VcasItemV2 {
    @meta.id
    id: number

    @expect.maxLength 40
    name: string

    qty: string
}

// `qty` retyped through a recreate (DROP TABLE of the old one)
@db.table 'vcas_items'
@db.sync.method 'recreate'
export interface VcasItemV3 {
    @meta.id
    id: number

    @expect.maxLength 40
    name: string

    qty: number
}

// `qty` retyped through a drop-and-recreate
@db.table 'vcas_items'
@db.sync.method 'drop'
export interface VcasItemV4 {
    @meta.id
    id: number

    @expect.maxLength 40
    name: string

    qty: string
}

@db.view 'vcas_names'
@db.view.for VcasItemV1
export interface VcasNames {
    id: VcasItemV1.id
    name: VcasItemV1.name
}

@db.view 'vcas_qtys'
@db.view.for VcasItemV1
export interface VcasQtys {
    id: VcasItemV1.id
    qty: VcasItemV1.qty
}
