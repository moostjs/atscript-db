// Fixture for with-operands.spec.ts: a related row with nested objects.
@db.table 'wo_authors'
@db.depth.limit 2
export interface WoAuthor {
    @meta.id
    id: number.int

    name: string

    address?: {
        city?: string
        street?: string
    }

    @db.json
    profile?: { site?: string }

    @db.rel.FK
    mentorId?: WoAuthor.id

    @db.rel.to
    mentor?: WoAuthor

    @db.rel.from
    pupils?: WoAuthor[]
}
