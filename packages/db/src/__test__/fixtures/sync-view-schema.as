// Views in a `@db.schema` (schema-sync.spec.ts, "views in a @db.schema"):
// sync drops a changed, renamed or removed one in its schema.

@db.table 'svs_items'
@db.schema 'app'
export interface SvsItem {
    @meta.id
    id: number

    label: string
}

@db.view 'svs_labels'
@db.schema 'app'
@db.view.for SvsItem
export interface SvsLabels {
    id: SvsItem.id
    label: SvsItem.label
}

// Its filter changed: recreated
@db.view 'svs_labels'
@db.schema 'app'
@db.view.for SvsItem
@db.view.filter `SvsItem.label != ''`
export interface SvsLabelsV2 {
    id: SvsItem.id
    label: SvsItem.label
}

// Renamed
@db.view 'svs_names'
@db.view.renamed 'svs_labels'
@db.schema 'app'
@db.view.for SvsItem
@db.view.filter `SvsItem.label != ''`
export interface SvsNames {
    id: SvsItem.id
    label: SvsItem.label
}
