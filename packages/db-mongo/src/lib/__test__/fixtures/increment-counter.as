// Fixture for increment-counter-server.spec.ts — `@db.default.increment` on
// MongoDB takes its values from a counter document, created on the first insert.

@db.table 'ic_plain'
export interface IcPlain {
    @meta.id
    @db.default.increment
    id: number

    name?: string
}

@db.table 'ic_start'
export interface IcStart {
    @meta.id
    @db.default.increment 1000
    id: number

    name?: string
}
