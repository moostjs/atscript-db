// derived.live.spec.ts: the JSON column a derived column reads is renamed —
// SQL Server refuses to rename it while the computed column exists (15336).

@db.table 'dv_src'
export interface DvSrcV1 {
    @meta.id
    id: number

    @db.json
    payload: {
        customer: {
            id: string
        }
    }

    @db.column.derived
    @db.index.plain
    cid?: DvSrcV1.payload.customer.id
}

@db.table 'dv_src'
export interface DvSrcV2 {
    @meta.id
    id: number

    @db.json
    @db.column.renamed 'payload'
    body: {
        customer: {
            id: string
        }
    }

    @db.column.derived
    @db.index.plain
    cid?: DvSrcV2.body.customer.id
}
