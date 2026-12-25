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
