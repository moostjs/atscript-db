// SQL Server checks the foreign keys, Atscript DB runs their onDelete actions
// (fk-existence.live.spec.ts): every key is NO ACTION on the server.

@db.table 'fx_owners'
@db.depth.limit 3
export interface FxOwner {
    @meta.id
    id: number.int

    name: string

    @db.rel.from
    projects?: FxProject[]
}

// Deleted with its owner (cascade); tagged through FxProjectTag
@db.table 'fx_projects'
@db.depth.limit 3
export interface FxProject {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    ownerId: FxOwner.id

    @db.rel.to
    owner?: FxOwner

    @db.rel.from
    tasks?: FxTask[]

    @db.rel.via FxProjectTag
    tags?: FxTag[]
}

// Deleted with its project (cascade); its reviewer set to NULL when the reviewer goes
@db.table 'fx_tasks'
export interface FxTask {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    projectId: FxProject.id

    @db.rel.FK
    @db.rel.onDelete 'setNull'
    reviewerId?: FxOwner.id
}

// Keeps its owner (restrict)
@db.table 'fx_notes'
export interface FxNote {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    @db.rel.onDelete 'restrict'
    ownerId: FxOwner.id

    text?: string
}

// Keeps its owner: a key without an onDelete action (NO ACTION on the server)
@db.table 'fx_invoices'
export interface FxInvoice {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    ownerId: FxOwner.id
}

// Keeps its owner (noAction)
@db.table 'fx_badges'
export interface FxBadge {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    @db.rel.onDelete 'noAction'
    ownerId: FxOwner.id
}

@db.table 'fx_tags'
export interface FxTag {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'fx_tag_name'
    name: string
}

@db.table 'fx_project_tags'
export interface FxProjectTag {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    projectId: FxProject.id

    @db.rel.FK
    tagId: FxTag.id
}

// A self-reference without an onDelete action
@db.table 'fx_nodes'
export interface FxNode {
    @meta.id
    id: number.int

    label: string

    @db.rel.FK
    parentId?: FxNode.id
}

// A self-reference without an onDelete action, with children the core cascades
@db.table 'fx_folders'
export interface FxFolder {
    @meta.id
    id: number.int

    @db.rel.FK
    parentId?: FxFolder.id
}

@db.table 'fx_files'
export interface FxFile {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    folderId: FxFolder.id
}

// A post's comments form a tree: a reply goes with the comment it answers (a
// self-reference with cascade), its reactions go with it too
@db.table 'fx_posts'
export interface FxPost {
    @meta.id
    id: number.int
}

@db.table 'fx_comments'
export interface FxComment {
    @meta.id
    id: number.int

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    postId: FxPost.id

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    parentId?: FxComment.id
}

@db.table 'fx_reactions'
export interface FxReaction {
    @meta.id
    id: number.int

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    commentId: FxComment.id
}

// A key of two columns
@db.table 'fx_orders'
export interface FxOrder {
    @meta.id
    tenant: string

    @meta.id
    no: number.int
}

@db.table 'fx_lines'
export interface FxLine {
    @meta.id
    id: number.int

    @db.rel.FK 'order'
    tenant: FxOrder.tenant

    @db.rel.FK 'order'
    no: FxOrder.no
}
