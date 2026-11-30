// A managed view over a table the run rebuilds or retypes (schema-sync.spec.ts,
// "a managed view over a table the run rebuilds or retypes"). One table per
// type-change strategy — in place, `'recreate'`, `'drop'` — each read by an
// unchanged view that does not read the retyped `qty`; the in-place table
// also by one that selects `qty` and one that filters on it.

@db.table 'svc_modify'
export interface SvcModify {
    @meta.id
    id: number

    label: string
    qty: number
    note?: string
}

@db.table 'svc_recreate'
@db.sync.method 'recreate'
export interface SvcRecreate {
    @meta.id
    id: number

    label: string
    qty: number
    note?: string
}

@db.table 'svc_drop'
@db.sync.method 'drop'
export interface SvcDrop {
    @meta.id
    id: number

    label: string
    qty: number
    note?: string
}

@db.view 'svc_modify_view'
@db.view.for SvcModify
export interface SvcModifyView {
    id: SvcModify.id
    label: SvcModify.label
}

@db.view 'svc_recreate_view'
@db.view.for SvcRecreate
export interface SvcRecreateView {
    id: SvcRecreate.id
    label: SvcRecreate.label
}

@db.view 'svc_drop_view'
@db.view.for SvcDrop
export interface SvcDropView {
    id: SvcDrop.id
    label: SvcDrop.label
}

@db.view 'svc_modify_qty_view'
@db.view.for SvcModify
export interface SvcModifyQtyView {
    id: SvcModify.id
    qty: SvcModify.qty
}

@db.view 'svc_modify_filtered_view'
@db.view.for SvcModify
@db.view.filter `SvcModify.qty > 0`
export interface SvcModifyFilteredView {
    id: SvcModify.id
    label: SvcModify.label
}

// An FK-only change: svc_children gains a foreign key
@db.table 'svc_parents'
export interface SvcParent {
    @meta.id
    id: number

    code: string
}

@db.table 'svc_children'
export interface SvcChildV1 {
    @meta.id
    id: number

    parentId: number
    label: string
}

@db.table 'svc_children'
export interface SvcChildV2 {
    @meta.id
    id: number

    @db.rel.FK
    parentId: SvcParent.id

    label: string
}

@db.view 'svc_child_labels'
@db.view.for SvcChildV1
export interface SvcChildLabels {
    id: SvcChildV1.id
    label: SvcChildV1.label
}
