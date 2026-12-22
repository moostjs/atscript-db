@db.table 'fw_users'
export interface FwUser {
    @meta.id
    id: number
    name?: string
}

// "created by", kept through every update, cleared when the user goes
@db.table 'fw_docs'
export interface FwDoc {
    @meta.id
    id: number
    title?: string
    @db.writable.create
    code?: string
    createdAt?: number.timestamp.created
    @db.rel.FK
    @db.rel.onDelete 'setNull'
    @db.writable.create
    createdBy?: FwUser.id | null
}

@db.table 'fw_tickets'
export interface FwTicket {
    @meta.id
    id: number
    @db.default '1'
    @db.rel.FK
    @db.rel.onDelete 'setDefault'
    assigneeId: FwUser.id
}

@db.table 'fw_orders'
export interface FwOrder {
    @meta.id
    tenant: string
    @meta.id
    no: number
}

@db.table 'fw_lines'
export interface FwLine {
    @meta.id
    id: number
    @db.rel.FK 'order'
    tenant: FwOrder.tenant
    @db.rel.FK 'order'
    no: FwOrder.no
}

@db.table 'fw_projects'
@db.depth.limit 2
export interface FwProject {
    @meta.id
    id: number
    title: string
    @db.rel.FK
    ownerId: FwUser.id
    @db.rel.to
    owner?: FwUser
    @db.rel.from
    tasks?: FwTask[]
}

@db.table 'fw_tasks'
@db.depth.limit 2
export interface FwTask {
    @meta.id
    id: number
    title: string
    @db.rel.FK
    projectId: FwProject.id
    @db.rel.to
    project?: FwProject
    @db.rel.FK 'reviewer'
    reviewerId?: FwUser.id
}

@db.table 'fw_articles'
@db.depth.limit 2
export interface FwArticle {
    @meta.id
    id: number
    @db.rel.via FwArticleTag
    tags?: FwTag[]
}

@db.table 'fw_tags'
export interface FwTag {
    @meta.id
    @db.default.increment
    id: number
    name: string
    @db.rel.FK
    ownerId?: FwUser.id
}

@db.table 'fw_article_tags'
export interface FwArticleTag {
    @meta.id
    @db.rel.FK
    articleId: FwArticle.id
    @meta.id
    @db.rel.FK
    tagId: FwTag.id
}

@db.table 'fw_hires'
export interface FwHire {
    @meta.id
    id: number
    @db.rel.FK 'owner'
    @db.rel.onDelete 'cascade'
    ownerId?: FwUser.id
    @db.rel.FK 'backup'
    @db.rel.onDelete 'setDefault'
    @db.default '1'
    backupId?: FwUser.id
}
