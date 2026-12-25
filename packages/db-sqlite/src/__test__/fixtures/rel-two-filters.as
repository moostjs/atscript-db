// Fixture for rel-two-filters.spec.ts: relations over one key, told apart by a filter.
@db.table 'rt_posts'
@db.depth.limit 2
export interface RtPost {
    @meta.id
    id: number

    title: string

    @db.rel.from
    comments?: RtComment[]

    @db.rel.from
    @db.rel.filter `RtComment.visible = true`
    visibleComments?: RtComment[]
}

@db.table 'rt_comments'
export interface RtComment {
    @meta.id
    id: number

    visible: boolean

    @db.rel.FK
    postId: RtPost.id

    @db.rel.to
    post?: RtPost

    @db.rel.to
    @db.rel.filter `RtPost.title != 'draft'`
    livePost?: RtPost
}
