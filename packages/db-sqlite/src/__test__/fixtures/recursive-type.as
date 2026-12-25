export interface RecNode {
    name: string
    child?: RecNode
}

@db.table 'rec_plain'
export interface RecPlain {
    @meta.id
    id: number
    root?: RecNode
}

@db.table 'rec_json'
export interface RecJson {
    @meta.id
    id: number
    @db.json
    root?: RecNode
    list?: RecNode[]
}

@db.table 'rec_inner'
export interface RecInner {
    @meta.id
    id: number
    note: {
        text: string
        @db.json
        node?: RecNode
    }
}
