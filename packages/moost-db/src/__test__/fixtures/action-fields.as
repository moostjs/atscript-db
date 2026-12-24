// Fields the listed actions are judged on, fields a PUT keeps (action-fields.spec.ts).

@db.table 'af_docs'
export interface AfDoc {
    @meta.id
    id: number.int

    @db.index.unique 'af_code'
    code: string

    title?: string

    secret?: string

    info?: {
        a?: string
        b?: string
    }
}

@db.view 'af_rows'
@db.view.for AfDoc
@db.view.writable
export interface AfRow extends AfDoc {
    @db.compute `id * 2`
    doubled: number
}
