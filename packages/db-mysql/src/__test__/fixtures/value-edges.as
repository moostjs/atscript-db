// Fixture for invalid-values.live.spec.ts: a value the server refuses, a page
// of no rows, a counter that holds NULL.

@db.table 've_teams'
export interface VeTeam {
    @meta.id
    id: number

    @db.rel.from
    items: VeItem[]
}

@db.table 've_items'
export interface VeItem {
    @meta.id
    id: number

    @db.mysql.type "VARCHAR(5)"
    code?: string

    @db.index.fulltext 've_text'
    name?: string

    qty?: number.int.int32

    @db.mysql.type "INT"
    visits?: number

    port?: number.int.uint16.port

    ratio?: decimal

    @db.mysql.type "TIMESTAMP"
    seenAt?: number.timestamp

    @db.rel.FK
    teamId?: VeTeam.id
}
