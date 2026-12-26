// The versions of one app whose field gets another name

@db.table 'pe_tasks'
export interface PeTask {
    @meta.id
    id: number
    title: string
    hours?: number
}

@db.table 'pe_tasks'
export interface PeTaskNewName {
    @meta.id
    id: number
    title: string
    estimate?: number
}

@db.table 'pe_tasks'
export interface PeTaskRenamed {
    @meta.id
    id: number
    title: string
    @db.column.renamed 'hours'
    estimate?: number
}

@db.table 'pe_people'
export interface PePerson {
    @meta.id
    id: number
}

@db.view 'pe_legacy'
export interface PeLegacy {
    id: number
}
