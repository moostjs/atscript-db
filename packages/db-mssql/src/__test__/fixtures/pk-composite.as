// pk-retarget.live.spec.ts: a key of one IDENTITY column becomes a key of two
// columns, and back (the IDENTITY added to a populated table numbers its rows).

@db.table 'pkc_enrollments'
export interface PkcSingle {
    @meta.id
    @db.default.increment
    id: number

    studentId: number

    courseId: number

    grade?: string
}

@db.table 'pkc_enrollments'
export interface PkcComposite {
    @meta.id
    studentId: number

    @meta.id
    courseId: number

    grade?: string
}
