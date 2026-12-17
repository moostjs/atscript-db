// Array fields compare by element and take $size (array-filters.spec.ts).

@db.table 'af_rows'
export interface AfRow {
    @meta.id
    id: number

    region: string

    tags?: string[]

    scores?: number[]
}
