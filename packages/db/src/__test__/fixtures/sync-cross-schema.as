// Sources and FK targets in another `@db.schema` (schema-sync.spec.ts, "views
// and tables in a @db.schema"): a managed view without a schema reading an
// external view of `reporting`, and a table referencing one in `ref`.

@db.view 'rep_totals'
@db.schema 'reporting'
export interface RepTotals {
    id: number
    total: number
}

@db.view 'csx_totals'
@db.view.for RepTotals
export interface CsxTotals {
    id: RepTotals.id
    total: RepTotals.total
}

@db.table 'csx_parents'
@db.schema 'ref'
export interface CsxParent {
    @meta.id
    id: number
}

@db.table 'csx_children'
export interface CsxChild {
    @meta.id
    id: number

    @db.rel.FK
    parentId: CsxParent.id
}
