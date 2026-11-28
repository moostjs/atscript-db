// A deterministic mesh of 20 tables for nav-mesh.spec.ts: every table has a
// `@db.rel.to` to the next one, the `@db.rel.from` inverse of the previous
// one's, and either a second `@db.rel.to` (odd) or a `@db.rel.via` through a
// junction (even). Flattening a table through its navigation properties
// would grow exponentially with the mesh; a table's flatten stops at them.

@db.table 'mesh_0'
export interface Mesh0 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n0'
    nextId?: Mesh1.id

    @db.rel.to 'n0'
    next?: Mesh1

    @db.rel.from 'n19'
    prevs?: Mesh19[]

    @db.rel.via MeshLink0
    links?: Mesh3[]
}

@db.table 'mesh_link_0'
export interface MeshLink0 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh0.id

    @db.rel.FK
    toId: Mesh3.id
}

@db.table 'mesh_1'
export interface Mesh1 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n1'
    nextId?: Mesh2.id

    @db.rel.to 'n1'
    next?: Mesh2

    @db.rel.from 'n0'
    prevs?: Mesh0[]

    @db.rel.FK 's1'
    skipId?: Mesh6.id

    @db.rel.to 's1'
    skip?: Mesh6
}

@db.table 'mesh_2'
export interface Mesh2 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n2'
    nextId?: Mesh3.id

    @db.rel.to 'n2'
    next?: Mesh3

    @db.rel.from 'n1'
    prevs?: Mesh1[]

    @db.rel.via MeshLink2
    links?: Mesh5[]
}

@db.table 'mesh_link_2'
export interface MeshLink2 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh2.id

    @db.rel.FK
    toId: Mesh5.id
}

@db.table 'mesh_3'
export interface Mesh3 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n3'
    nextId?: Mesh4.id

    @db.rel.to 'n3'
    next?: Mesh4

    @db.rel.from 'n2'
    prevs?: Mesh2[]

    @db.rel.FK 's3'
    skipId?: Mesh8.id

    @db.rel.to 's3'
    skip?: Mesh8
}

@db.table 'mesh_4'
export interface Mesh4 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n4'
    nextId?: Mesh5.id

    @db.rel.to 'n4'
    next?: Mesh5

    @db.rel.from 'n3'
    prevs?: Mesh3[]

    @db.rel.via MeshLink4
    links?: Mesh7[]
}

@db.table 'mesh_link_4'
export interface MeshLink4 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh4.id

    @db.rel.FK
    toId: Mesh7.id
}

@db.table 'mesh_5'
export interface Mesh5 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n5'
    nextId?: Mesh6.id

    @db.rel.to 'n5'
    next?: Mesh6

    @db.rel.from 'n4'
    prevs?: Mesh4[]

    @db.rel.FK 's5'
    skipId?: Mesh10.id

    @db.rel.to 's5'
    skip?: Mesh10
}

@db.table 'mesh_6'
export interface Mesh6 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n6'
    nextId?: Mesh7.id

    @db.rel.to 'n6'
    next?: Mesh7

    @db.rel.from 'n5'
    prevs?: Mesh5[]

    @db.rel.via MeshLink6
    links?: Mesh9[]
}

@db.table 'mesh_link_6'
export interface MeshLink6 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh6.id

    @db.rel.FK
    toId: Mesh9.id
}

@db.table 'mesh_7'
export interface Mesh7 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n7'
    nextId?: Mesh8.id

    @db.rel.to 'n7'
    next?: Mesh8

    @db.rel.from 'n6'
    prevs?: Mesh6[]

    @db.rel.FK 's7'
    skipId?: Mesh12.id

    @db.rel.to 's7'
    skip?: Mesh12
}

@db.table 'mesh_8'
export interface Mesh8 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n8'
    nextId?: Mesh9.id

    @db.rel.to 'n8'
    next?: Mesh9

    @db.rel.from 'n7'
    prevs?: Mesh7[]

    @db.rel.via MeshLink8
    links?: Mesh11[]
}

@db.table 'mesh_link_8'
export interface MeshLink8 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh8.id

    @db.rel.FK
    toId: Mesh11.id
}

@db.table 'mesh_9'
export interface Mesh9 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n9'
    nextId?: Mesh10.id

    @db.rel.to 'n9'
    next?: Mesh10

    @db.rel.from 'n8'
    prevs?: Mesh8[]

    @db.rel.FK 's9'
    skipId?: Mesh14.id

    @db.rel.to 's9'
    skip?: Mesh14
}

@db.table 'mesh_10'
export interface Mesh10 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n10'
    nextId?: Mesh11.id

    @db.rel.to 'n10'
    next?: Mesh11

    @db.rel.from 'n9'
    prevs?: Mesh9[]

    @db.rel.via MeshLink10
    links?: Mesh13[]
}

@db.table 'mesh_link_10'
export interface MeshLink10 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh10.id

    @db.rel.FK
    toId: Mesh13.id
}

@db.table 'mesh_11'
export interface Mesh11 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n11'
    nextId?: Mesh12.id

    @db.rel.to 'n11'
    next?: Mesh12

    @db.rel.from 'n10'
    prevs?: Mesh10[]

    @db.rel.FK 's11'
    skipId?: Mesh16.id

    @db.rel.to 's11'
    skip?: Mesh16
}

@db.table 'mesh_12'
export interface Mesh12 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n12'
    nextId?: Mesh13.id

    @db.rel.to 'n12'
    next?: Mesh13

    @db.rel.from 'n11'
    prevs?: Mesh11[]

    @db.rel.via MeshLink12
    links?: Mesh15[]
}

@db.table 'mesh_link_12'
export interface MeshLink12 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh12.id

    @db.rel.FK
    toId: Mesh15.id
}

@db.table 'mesh_13'
export interface Mesh13 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n13'
    nextId?: Mesh14.id

    @db.rel.to 'n13'
    next?: Mesh14

    @db.rel.from 'n12'
    prevs?: Mesh12[]

    @db.rel.FK 's13'
    skipId?: Mesh18.id

    @db.rel.to 's13'
    skip?: Mesh18
}

@db.table 'mesh_14'
export interface Mesh14 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n14'
    nextId?: Mesh15.id

    @db.rel.to 'n14'
    next?: Mesh15

    @db.rel.from 'n13'
    prevs?: Mesh13[]

    @db.rel.via MeshLink14
    links?: Mesh17[]
}

@db.table 'mesh_link_14'
export interface MeshLink14 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh14.id

    @db.rel.FK
    toId: Mesh17.id
}

@db.table 'mesh_15'
export interface Mesh15 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n15'
    nextId?: Mesh16.id

    @db.rel.to 'n15'
    next?: Mesh16

    @db.rel.from 'n14'
    prevs?: Mesh14[]

    @db.rel.FK 's15'
    skipId?: Mesh0.id

    @db.rel.to 's15'
    skip?: Mesh0
}

@db.table 'mesh_16'
export interface Mesh16 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n16'
    nextId?: Mesh17.id

    @db.rel.to 'n16'
    next?: Mesh17

    @db.rel.from 'n15'
    prevs?: Mesh15[]

    @db.rel.via MeshLink16
    links?: Mesh19[]
}

@db.table 'mesh_link_16'
export interface MeshLink16 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh16.id

    @db.rel.FK
    toId: Mesh19.id
}

@db.table 'mesh_17'
export interface Mesh17 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n17'
    nextId?: Mesh18.id

    @db.rel.to 'n17'
    next?: Mesh18

    @db.rel.from 'n16'
    prevs?: Mesh16[]

    @db.rel.FK 's17'
    skipId?: Mesh2.id

    @db.rel.to 's17'
    skip?: Mesh2
}

@db.table 'mesh_18'
export interface Mesh18 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n18'
    nextId?: Mesh19.id

    @db.rel.to 'n18'
    next?: Mesh19

    @db.rel.from 'n17'
    prevs?: Mesh17[]

    @db.rel.via MeshLink18
    links?: Mesh1[]
}

@db.table 'mesh_link_18'
export interface MeshLink18 {
    @meta.id
    id: number

    @db.rel.FK
    fromId: Mesh18.id

    @db.rel.FK
    toId: Mesh1.id
}

@db.table 'mesh_19'
export interface Mesh19 {
    @meta.id
    id: number

    name: string

    info: {
        code: string
    }

    @db.rel.FK 'n19'
    nextId?: Mesh0.id

    @db.rel.to 'n19'
    next?: Mesh0

    @db.rel.from 'n18'
    prevs?: Mesh18[]

    @db.rel.FK 's19'
    skipId?: Mesh4.id

    @db.rel.to 's19'
    skip?: Mesh4
}
