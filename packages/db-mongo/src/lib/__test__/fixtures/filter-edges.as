// Fixture for filter-edges-server.spec.ts

@db.table 'fe_teams'
export interface FeTeam {
    @meta.id
    id: number

    name: string

    @db.rel.from
    items: FeItem[]
}

@db.table 'fe_items'
export interface FeItem {
    @meta.id
    id: number

    @db.index.fulltext 'fe_text'
    name?: string

    @db.index.plain
    @db.index.fulltext 'fe_text'
    no?: number.int

    @db.column.collate 'nocase'
    label?: string

    qty?: number

    @db.index.geo
    at?: db.geoPoint

    @db.rel.FK
    teamId?: FeTeam.id

    @db.rel.to
    team?: FeTeam

    @db.rel.via FeItemTag
    tags?: FeTag[]
}

@db.table 'fe_tags'
export interface FeTag {
    @meta.id
    id: number

    name: string
}

@db.table 'fe_item_tags'
export interface FeItemTag {
    @meta.id
    id: number

    @db.rel.FK
    itemId: FeItem.id

    @db.rel.FK
    tagId: FeTag.id
}
