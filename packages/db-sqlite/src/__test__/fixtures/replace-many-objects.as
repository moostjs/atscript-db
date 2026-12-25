// Fixture for replace-many-objects.spec.ts.
@db.table 'rm_items'
export interface RmItem {
    @meta.id
    id: number

    views: number

    note?: string

    address?: {
        city: string
        geo?: { lat: number }
    }
}

@db.table 'rm_loose'
export interface RmLoose {
    @meta.id
    id: number

    note?: string
}

@db.table 'rm_stamped'
export interface RmStamped extends RmLoose {
    @db.onUpdate.now
    updatedAt?: number.timestamp

    @db.column.version
    version: number
}
