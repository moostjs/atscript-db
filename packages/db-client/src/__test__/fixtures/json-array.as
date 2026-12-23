// A @db.json array and one inside an encrypted object next to a plain array
// (json-array-preflight.spec.ts).
@db.table 'json_docs'
export interface JsonDoc {
    @meta.id
    id: number

    @db.json
    tags: string[]

    labels: string[]

    @db.encrypted
    card?: {
        number: string
        limits: number[]
    }
}
