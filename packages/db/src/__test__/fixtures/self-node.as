@db.table 'self_nodes'
export interface SelfNode {
    @meta.id
    id: number

    @db.index.unique
    slug: string

    @db.rel.FK
    parentSlug?: SelfNode.slug
}
