// A post's comments form a tree: a reply goes with the comment it answers
// (a self-reference with cascade), its reactions go with it too
// (fk-existence-integrity.spec.ts).

@db.table 'ct_posts'
export interface CtPost {
    @meta.id
    id: number
}

@db.table 'ct_comments'
export interface CtComment {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    postId: CtPost.id

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    parentId?: CtComment.id
}

@db.table 'ct_reactions'
export interface CtReaction {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    commentId: CtComment.id
}
