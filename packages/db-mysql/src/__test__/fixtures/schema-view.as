// A table and a view over it in a `@db.schema` — on MySQL, a database
// (schema-sync-primitives.spec.ts, since 0.1.205).

@db.table 'sv_items'
@db.schema 'sales'
export interface SvItem {
    @meta.id
    id: number

    label: string
}

@db.view 'sv_labels'
@db.schema 'sales'
@db.view.for SvItem
export interface SvLabels {
    id: SvItem.id
    label: SvItem.label
}
