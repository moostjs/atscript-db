// Fields with limits in related rows and in rows with an owner (op-limits-related.spec.ts).

@db.table 'olr_teams'
@db.depth.limit 2
export interface OlrTeam {
    @meta.id
    id: number.int

    @expect.max 10
    size: number.int

    @db.rel.from
    members?: OlrMember[]
}

@db.table 'olr_members'
@db.depth.limit 2
export interface OlrMember {
    @meta.id
    id: number.int

    @expect.max 40
    hours: number.int

    @db.rel.FK
    teamId: OlrTeam.id

    @db.rel.to
    team?: OlrTeam
}

@db.table 'olr_owned'
@db.table.ownedBy 'tenantId'
export interface OlrOwned {
    @meta.id
    id: number.int

    tenantId: string.required

    @expect.max 40
    hours: number.int
}
