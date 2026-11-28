// Fixture for nested-to-preflight.spec.ts: a patch's `@db.rel.to` data is
// checked with the related table's rules.

@db.table "nt_authors"
export interface NtAuthor {
  @meta.id
  id: number

  name: string

  tags: string[]

  @db.patch.strategy "merge"
  links: {
    @expect.array.key
    url: string
    label: string
  }[]

  @db.json
  settings?: {
    theme: string
  }
}

@db.table "nt_posts"
export interface NtPost {
  @meta.id
  id: number

  title: string

  @db.rel.FK
  authorId: NtAuthor.id

  @db.rel.to
  author?: NtAuthor
}
