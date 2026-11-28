// `@db.depth.limit` on `@db.rel.via` nested writes (since 0.1.199): an entry
// that creates or changes a target row is a nesting level, an entry that only
// links an existing row by its key is not.

@db.table 'vd_tags'
export interface VdTag {
    @meta.id
    @db.default.increment
    id: number

    label: string

    @db.rel.from
    notes?: VdTagNote[]
}

@db.table 'vd_tag_notes'
export interface VdTagNote {
    @meta.id
    @db.default.increment
    id: number

    body: string

    @db.rel.FK
    tagId: VdTag.id
}

// No @db.depth.limit: limit 0
@db.table 'vd_tasks'
export interface VdTask {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.via VdTaskTag
    tags?: VdTag[]
}

@db.table 'vd_task_tags'
export interface VdTaskTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    taskId: VdTask.id

    @db.rel.FK
    tagId: VdTag.id
}

@db.table 'vd_boards'
@db.depth.limit 1
export interface VdBoard {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.via VdBoardTag
    tags?: VdTag[]

    @db.rel.from
    comments?: VdComment[]
}

@db.table 'vd_board_tags'
export interface VdBoardTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    boardId: VdBoard.id

    @db.rel.FK
    tagId: VdTag.id
}

@db.table 'vd_comments'
export interface VdComment {
    @meta.id
    @db.default.increment
    id: number

    body: string

    @db.rel.FK
    boardId: VdBoard.id

    @db.rel.via VdCommentTag
    tags?: VdTag[]
}

@db.table 'vd_comment_tags'
export interface VdCommentTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    commentId: VdComment.id

    @db.rel.FK
    tagId: VdTag.id
}
