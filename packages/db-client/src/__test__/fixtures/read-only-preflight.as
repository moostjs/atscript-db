// Required fields a replace may leave out (read-only-preflight.spec.ts).

@db.table 'rp_docs'
export interface RpDoc {
    @meta.id
    id: number

    title: string

    code: string

    req: {
        a: string
        deep: {
            b: string
        }
    }
}
