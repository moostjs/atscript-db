// Thin views on MongoDB (since 0.1.205): a view that `extends` its entry
// table. Its inherited relations load under the entry's name; the search
// indexes its inherited fields declare stay the table's.

@db.table 'mx_customers'
export interface MxCustomer {
    @meta.id
    id: number

    name: string
}

@db.table 'mx_tasks'
export interface MxTask {
    @meta.id
    id: number

    title: string

    @db.rel.FK
    customerId: MxCustomer.id

    @db.rel.to
    customer?: MxCustomer

    @db.rel.from
    notes?: MxNote[]

    @db.rel.via MxTaskTag
    tags?: MxTag[]
}

@db.table 'mx_notes'
export interface MxNote {
    @meta.id
    id: number

    @db.rel.FK
    taskId: MxTask.id

    body: string
}

@db.table 'mx_tags'
export interface MxTag {
    @meta.id
    id: number

    label: string
}

@db.table 'mx_task_tags'
export interface MxTaskTag {
    @meta.id
    id: number

    @db.rel.FK
    taskId: MxTask.id

    @db.rel.FK
    tagId: MxTag.id
}

@db.view 'mx_task_rows'
@db.view.for MxTask
export interface MxTaskRow extends MxTask {}

// Atlas Search on the table's fields (not synced: no Atlas in the memory server)
@db.table 'mx_articles'
export interface MxArticle {
    @meta.id
    id: number

    @db.mongo.search.text 'lucene.english', 'mx_text'
    title: string

    @db.mongo.search.autocomplete 'mx_ac'
    slug: string
}

@db.view 'mx_article_rows'
@db.view.for MxArticle
export interface MxArticleRow extends MxArticle {}
