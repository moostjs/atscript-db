// The name a table is renamed away from, declared again.
@db.table 'rr_people'
@db.table.renamed 'rr_users'
export interface RrPeople {
    @meta.id
    id: number
    name?: string
}

@db.table 'rr_users'
export interface RrUsers {
    @meta.id
    id: number
    login?: string
}

@db.table 'rr_users'
export interface RrBefore {
    @meta.id
    id: number
    name?: string
}
