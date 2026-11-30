// Generated models used as `Client<typeof X>` type arguments (client-shape.spec.ts).

@db.table 'cs_authors'
export interface CsAuthor {
    @meta.id
    id: number

    name: string

    @db.rel.from
    posts: CsPost[]
}

@db.table 'cs_posts'
export interface CsPost {
    @meta.id
    id: number

    title: string

    tags: string[]

    views: number

    @db.rel.FK
    authorId: CsAuthor.id

    @db.rel.to
    author?: CsAuthor
}

@db.table 'cs_featured'
export interface CsFeatured extends CsPost {
    rank: number
}

// A table's read model: the client reads it, writes CsPost (Client<T, W>)
@db.view 'cs_post_rows'
@db.view.for CsPost
@db.view.joins CsAuthor, `CsAuthor.id = CsPost.authorId`, 'left'
@db.view.writable
export interface CsPostRow extends CsPost {
    authorName?: CsAuthor.name

    @db.compute `views * 2`
    score: number

    @db.compute.host 'id'
    unread?: number.int
}

export interface CsPlain {
    a: string
}
