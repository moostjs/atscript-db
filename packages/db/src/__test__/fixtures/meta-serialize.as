// Fixture for meta-serialize.spec.ts — the type `/meta` serves: the annotation
// whitelist, and reference chains whose terminal field (the column's value
// domain) differs from the direct hop.

@db.table 'ms_dicts'
export interface MsDict {
    @meta.id
    code: string

    label: string
}

@db.table 'ms_issues'
export interface MsIssue {
    @meta.id
    id: number

    @meta.label 'Title'
    @db.column 'issue_title'
    title: string

    @db.rel.FK
    code: MsDict.code

    @db.rel.to
    dict?: MsDict

    @db.writeOnly
    secret?: string
}

// One hop away from the FK: code → MsIssue.code → MsDict.code
@db.view 'ms_issue_view'
@db.view.for MsIssue
export interface MsIssueView {
    id: MsIssue.id
    code: MsIssue.code
    title: MsIssue.title
}

// Three hops: x → MsIssueView.code → MsIssue.code → MsDict.code
export interface MsDeep {
    x: MsIssueView.code
}

// A chain that never passes an FK — re-pointed but not marked.
export interface MsPlain {
    note: MsIssue.title
}

// Self reference: the PK has no ref, the walk stops immediately.
@db.table 'ms_selfs'
export interface MsSelf {
    @meta.id
    id: number

    @db.rel.FK
    parentId?: MsSelf.id
}
