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
