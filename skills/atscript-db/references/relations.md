# relations

`@db.rel.FK` = a column with the key of another row. `@db.rel.to` / `.from` / `.via` = relation fields: not columns, loaded only through `$with`, filtered with `$some` / `$none` ([queries.md](queries.md#relational-predicates--some--none)).

```atscript
@db.table 'posts'
@db.depth.limit 1
export interface Post {
    @meta.id
    id: number
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    authorId: User.id
    @db.rel.to
    author: User            // the one row authorId names
    @db.rel.from
    comments: Comment[]     // rows whose foreign key names this row
    @db.rel.via PostTag
    tags: Tag[]             // through the junction table
}
```

| Annotation             | Foreign key is in          | Field                                                                                                                              |
| ---------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `@db.rel.to`           | this table                 | one row; optional if the key is optional                                                                                           |
| `@db.rel.from`         | the other table            | list; without `[]` = one-to-one (make the key `@db.index.unique`)                                                                  |
| `@db.rel.via Junction` | the junction               | list                                                                                                                               |
| `@db.rel.store`        | none: the store correlates | custom adapters with `supportsWithInRead()` only (every bundled adapter refuses the table); load only, a write → `NAV_STORE_WRITE` |

## Foreign keys

- Type = a chain ref to a `@meta.id` or `@db.index.unique` field of a `@db.table`; optional with `?` or `| null`. Checked by the database (SQL) or by Atscript DB before the write (MongoDB, memory) → `FK_VIOLATION`. SQL Server checks too, but Atscript DB runs `cascade` / `setNull` / `setDefault` there, and a change of a key that others refer to is refused (`FK_VIOLATION`) → [adapters-mssql.md](adapters-mssql.md).
- Without `@db.rel.FK`, `ownerId: User.id` is an ordinary column. On an interface that is no table it is only a picker hint.
- Two keys to one table → aliases on both sides: `@db.rel.FK 'reporter'` + `@db.rel.to 'reporter'` / `@db.rel.from 'reporter'`.
- Composite key of the target: one `@db.rel.FK 'order'` per key field under one alias, covering the whole key.
- In a nested object: fine at any depth. In a list or `@db.json`: compile error; behind a named interface (`lines: Line[]`) or an `annotate` entry there is NO error and nothing is checked.

## Relation fields

- Tree: `parentId?: Category.id` with `@db.rel.to parent?: Category` and `@db.rel.from children: Category[]`; each `$with` level loads one level.
- **Many-to-many**: put `@meta.id` on BOTH foreign keys of the junction. With an own `id` and no unique index, linking twice stores two links and loads the row twice. A junction may have one foreign key of ONE field to each side: no `via` inside one table (`Junction 'X' has multiple @db.rel.FK pointing to 'Y' — not supported`) and none over composite keys → use two `@db.rel.from` to the junction. Extra junction fields are not loaded by `via` (relate to the junction itself) and must be optional or have a default.
- **Lists are not inherited**: with `extends` of another `@db.table`, its `.from` / `.via` relations load nothing and refuse writes (warning). Put common fields in an interface without `@db.table` and declare lists per table. `.to` is inherited.
- `table.relatedTable(name)`, `table.foreignKeyOf(name)` (only `.to`) for generic code.

### Per-relation filter

`` @db.rel.filter `status = 'open'` `` on a relation: always applies in `$with` and `$some` / `$none`. Several filtered relations over one key may stand next to the full one. Fields against values only; on `via` a condition may read the junction (`TicketLabel.pinned = true and Label.name != 'x'`), but no `or` across both sides.

`@db.rel.filterable` lets HTTP clients use `$some` / `$none` on the relation; loading and server code need no permission.

## Referential actions

`@db.rel.onDelete` / `@db.rel.onUpdate` on the foreign key (composite: on exactly one of its fields):

| Rule                               | SQL databases                                                                   | MongoDB, memory                 |
| ---------------------------------- | ------------------------------------------------------------------------------- | ------------------------------- |
| `'cascade'`                        | children deleted                                                                | same                            |
| `'restrict'`                       | refused: `CONFLICT`, entry `FK_RESTRICT`                                        | same                            |
| `'setNull'` (key must be optional) | key emptied, create-only keys too                                               | same                            |
| `'setDefault'`                     | key = its `@db.default`; the default row must exist. **MySQL: refused at sync** | same                            |
| `'noAction'` / none                | refused                                                                         | **parent deleted, keys dangle** |

Always write a rule: tests on memory do not show the missing one. `onUpdate` does nothing on MongoDB / memory. Deeper than 15 levels (MySQL) / 100 (MongoDB, memory) → refused.

## Loading — `controls.$with`

```ts
await tasks.findMany({
  controls: {
    $with: [
      "project",
      "subtasks.assignee", // nested
      {
        name: "comments",
        filter: { hidden: false },
        controls: { $sort: { createdAt: -1 }, $limit: 5 },
      },
    ],
  },
});
```

- `filter` stands next to `name`: a `$filter` inside `controls` is IGNORED (all rows). `$sort` / `$skip` / `$limit` count per parent row.
- The filter narrows the loaded rows, never the parents. No match: list `[]`, single row `null`.
- `$select` works on both levels; join keys are read for you, the related rows keep theirs (exclude it by name). The same relation twice: the first filter / controls win.
- One query per relation, two for `via`. More than 32,766 parent rows on SQLite, 65,535 on PostgreSQL → raw driver error: read in pages. SQL Server: a key of several fields over more than about 1,000 parent rows → 400. Paged relations need SQLite 3.25 / MySQL 8 / MariaDB 10.2.
- Depth: unlimited in code, 4 levels over HTTP. Unknown name → `INVALID_QUERY`. Needs a table from a `DbSpace`.
- Adapters that read relations themselves refuse `$skip` / `$limit` in `$with` and `via`.

## Nested writes

Related rows inside insert / replace / patch, in one transaction with the row; keys between them are filled in (a sent key value is overwritten on insert). Permission: `@db.depth.limit` on the written table → [patch.md](patch.md#dbdepthlimit-n--security-guard-on-nested-writes). Linking by key needs none.

| Write        | List (`from`)                                                                                                     | Many-to-many (`via`)                                                                        |
| ------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| insert       | rows inserted                                                                                                     | entry with the key links (other fields ignored), without creates + links                    |
| `replaceOne` | the complete new list: known keys replaced, unknown inserted, missing DELETED; `[]` empties; left out = unchanged | complete list of links; missing unlinked; an entry with more fields replaces the target row |
| patch        | operators only (a plain array → `NAV_PATCH_PLAIN_VALUE`)                                                          | same                                                                                        |

| Patch operator | `from`                                    | `via`                                                                   |
| -------------- | ----------------------------------------- | ----------------------------------------------------------------------- |
| `$insert`      | add                                       | link by key, or create + link                                           |
| `$update`      | change by key; unknown key = no-op        | change the target (for all who use it); must be linked, else `CONFLICT` |
| `$upsert`      | change own row, else insert with this key | with key = `$update` (never links); without = create + link             |
| `$remove`      | delete by key                             | unlink only; not linked = no-op                                         |
| `$replace`     | complete list                             | complete list of links                                                  |

Order: remove → update → upsert → insert. `modifiedCount` counts the row itself only.

### Nested-write integrity

| #   | Rule                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Only rows of THIS record: a key under another parent → `CONFLICT` (409), nothing moves.                                                                                                                                                            |
| 2   | Entries of `$update` / `$remove` need the primary key (`INVALID_QUERY`); a child table without one takes no `$remove` (`NOT_SUPPORTED`): use `$replace`.                                                                                           |
| 3   | A `@db.rel.to` object in a patch changes the row the STORED key names: key empty → `FK_VIOLATION`; key changed in the same call, or another row's key inside → `INVALID_QUERY`. Point to another row with the key field.                           |
| 4   | Replace and patch reach lists only through a one-field key to the primary key; a patch through a `to` key of several fields → `INVALID_QUERY` (`its foreign key has several fields … Patch the row in its own table`). Insert works with all keys. |
| 5   | Rows created by a patch may bring their `to` row, no lists.                                                                                                                                                                                        |
| 6   | A relation as `null` → `NAV_NULL` (clear the key field instead). Relations of `updateMany` / `replaceMany` → `INVALID_QUERY`.                                                                                                                      |
| 7   | Nothing nested runs when the row did not match (missing, stale `$cas`).                                                                                                                                                                            |
| 8   | Checked before the first write, all in one transaction. On memory / MongoDB without a replica set a missing foreign key into a table written by the same call can leave a part written.                                                            |
| 9   | No `guard`, `check`, `isFieldVisible` and no controller hooks for the related tables; linking / replacing by key may name any row. A permission layer must refuse nested payloads.                                                                 |
| 10  | Keys are compared as the database does (case-insensitive on MySQL and SQL Server).                                                                                                                                                                 |

## `/meta`

Each foreign key's `ref` is shallow (`{ field, type: { id, metadata } }` with the target's `db.http.path`), so clients build pickers and load the target's `/meta` when needed. A field declared through a chain (`code: Issue.code` → `Dict.code`) carries the terminal ref and `db.rel.FK: true`. Relation trees are always expanded. `relations[]` → [moost-db.md](moost-db.md#meta-endpoint-shape). Pickers without a foreign key: `@ui.valueHelp`.

Docs: https://db.atscript.dev/relations/nested-write-rules , https://db.atscript.dev/relations/referential-actions
