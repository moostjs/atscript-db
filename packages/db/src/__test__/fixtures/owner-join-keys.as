// A table without an owner and two relations it joins by its own fields
@db.table 'oj_people'
export interface OjPerson {
    @meta.id
    id: number.int
    name: string
}

@db.table 'oj_visits'
export interface OjVisit {
    @meta.id
    id: number.int
    note: string

    @db.rel.FK 'guest'
    guestId: OjPerson.id

    @db.rel.FK 'host'
    hostId: OjPerson.id

    @db.rel.to 'guest'
    guest?: OjPerson

    @db.rel.to 'host'
    host?: OjPerson
}
