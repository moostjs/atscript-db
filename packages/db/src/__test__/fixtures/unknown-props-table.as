// The editor refuses 'ignore' here: the test puts it into the models at run time.
export interface UpAddress {
    city: string
}

@db.table 'up_table'
export interface UpTable {
    @meta.id
    id: number
    @db.column 'role_name'
    role?: string
}

@db.table 'up_object'
export interface UpObject {
    @meta.id
    id: number
    address: { city: string }
}

@db.table 'up_nullable'
export interface UpNullable {
    @meta.id
    id: number
    address: UpAddress | null
}

@db.table 'up_deep'
export interface UpDeep {
    @meta.id
    id: number
    home: {
        address: { city: string }
    }
}

@expect.unknownProps 'strip'
@db.table 'up_fine'
export interface UpFine {
    @meta.id
    id: number
    @db.json
    details: { city: string }
}
