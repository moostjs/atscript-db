---
outline: deep
---

# Relational Patches

<!--@include: ../_experimental-warning.md-->

When using `updateOne` or `bulkUpdate` (PATCH), FROM and VIA navigation properties require explicit **patch operators** instead of plain arrays. This gives you fine-grained control over which related records to create, update, or remove.

For single-table patch operations and embedded array patches, see [Update & Patch](/api/update-patch).

::: warning Requires `@db.depth.limit` on the parent table
Relational patches that write related rows are nested writes — every `@db.rel.from` operator, and a `@db.rel.via` operator entry that creates or changes a target row. For them the parent table **must** declare `@db.depth.limit N`; otherwise the patch is rejected with HTTP 400 (`DEPTH_EXCEEDED`). Linking an existing target by key (`$insert: [{ id: 5 }]`, a key-only `$replace` entry) and `$remove` are not gated. See [Deep Operations § `@db.depth.limit`](./deep-operations#depth-limit) for the gate, and [§ Depth Control § `maxDepth`](./deep-operations#depth-control) for the runtime cap.
:::

## Where Relational Patches Apply

Relational patches work on **navigation properties** — fields declared with `@db.rel.from` or `@db.rel.via`. They translate to real INSERT, UPDATE, and DELETE operations on the related tables and junction rows.

| Relation type  | Operators available | What happens                                     |
| -------------- | ------------------- | ------------------------------------------------ |
| `@db.rel.to`   | None needed         | Send partial object — parent is updated directly |
| `@db.rel.from` | All five operators  | INSERT / UPDATE / DELETE on child table          |
| `@db.rel.via`  | All five operators  | Manages both target records and junction entries |

## Operators

The same five patch operators used for [embedded array patches](/api/update-patch#embedded-array-patches) apply to relational patches — but instead of modifying JSON data in a single column, they translate to real INSERT, UPDATE, and DELETE operations on related tables.

When multiple operators appear on the same field, they are always applied in order: **remove -> update -> upsert -> insert** — regardless of the order they appear in the payload object.

## FROM Relation Patches {#from}

Operators on 1:N relations (`@db.rel.from`) translate to real database operations on the child table. The FK is automatically wired to the parent. Elements are identified by their **primary key** (`@meta.id`).

The following schema is used for FROM examples:

```atscript
import { Comment } from './comment'

@db.table 'tasks'
export interface Task {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.from
    comments: Comment[]
}
```

### `$insert` — Create New Children

```typescript
await tasks.updateOne({
  id: 1,
  comments: {
    $insert: [{ body: "Looks good!", authorId: 3 }],
  },
});
// INSERT INTO comments (body, authorId, taskId) VALUES ('Looks good!', 3, 1)
```

The FK (`taskId`) is set automatically from the parent's PK.

### `$remove` — Delete Children by PK

```typescript
await tasks.updateOne({
  id: 1,
  comments: {
    $remove: [{ id: 5 }],
  },
});
// DELETE FROM comments WHERE id = 5 AND taskId = 1
```

Every entry must carry the child's primary key, otherwise the patch is refused (`INVALID_QUERY`) and nothing is written. An entry that names no stored row is ignored. A child table without a primary key takes no `$remove` (`NOT_SUPPORTED`): send the remaining entries with `$replace` instead.

### `$update` — Patch Children by PK

```typescript
await tasks.updateOne({
  id: 1,
  comments: {
    $update: [{ id: 7, body: "Edited comment" }],
  },
});
// UPDATE comments SET body = 'Edited comment' WHERE id = 7
```

### `$upsert` — Insert or Update by PK

```typescript
await tasks.updateOne({
  id: 1,
  comments: {
    $upsert: [
      { id: 7, body: "Updated" }, // Has PK → update
      { body: "Brand new", authorId: 2 }, // No PK → insert with FK wired
    ],
  },
});
```

An item whose primary key names one of this record's children updates that child. Every other item is inserted, with the FK automatically set to the parent's PK — an item without a primary key, and one whose key names no stored row (inserted with that key).

::: warning Children of this record only
`$update`, `$upsert`, `$replace` and `$remove` only ever touch children of the record being patched. A child primary key that exists under a **different** parent, or under no parent, is rejected with `CONFLICT` (HTTP 409) and nothing is written. The child is never re-parented or overwritten. `$update` entries must carry the child's primary key; an entry without it is rejected with `INVALID_QUERY` (HTTP 400). Moving a child to another parent is a write on the child's own table.
:::

### `$replace` — Replace All Children

Deletes all existing children and inserts the new set:

```typescript
await tasks.updateOne({
  id: 1,
  comments: { $replace: [{ body: "Only comment", authorId: 1 }] },
});
```

This uses identity-preserving diff-sync — children with matching PKs are updated in place, not deleted and re-created. Only children whose PKs are absent from the new set are deleted. An entry whose PK names no stored row is inserted with that key. A PK that belongs to another parent's child is rejected with `CONFLICT` before anything is deleted.

## VIA Relation Patches {#via}

Operators on M:N relations (`@db.rel.via`) manage both the **target records** and the **junction table entries**:

```atscript
import { Tag } from './tag'
import { TaskTag } from './task-tag'

@db.table 'tasks'
@db.depth.limit 1     // needed for the entries that create or change a tag
export interface Task {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.rel.via TaskTag
    tags: Tag[]
}
```

### `$insert` — Add Tags

```typescript
// Create new target + junction entry
await tasks.updateOne({ id: 1, tags: { $insert: [{ name: "new-tag" }] } });

// Reference existing target — creates junction row only
await tasks.updateOne({ id: 1, tags: { $insert: [{ id: 5 }] } });
```

When a PK is provided, the target record is assumed to exist — only the junction entry is created. Without a PK, a new target record is inserted first.

### `$remove` — Unlink Tags

```typescript
await tasks.updateOne({ id: 1, tags: { $remove: [{ id: 5 }] } });
```

Removes the **junction entry** only — the target record (`Tag`) is preserved. Every entry must carry the target's primary key. To delete the target record itself, delete it from its own table.

### `$update` — Update Target Records

```typescript
await tasks.updateOne({ id: 1, tags: { $update: [{ id: 5, name: "renamed" }] } });
```

Updates the target record. The junction entry is untouched. The target must be **linked to this record already**; an unlinked target is rejected with `CONFLICT` (HTTP 409), whether or not it exists. Entries must carry the target's primary key.

### `$upsert` — Insert or Update Targets

```typescript
await tasks.updateOne({
  id: 1,
  tags: {
    $upsert: [
      { id: 5, name: "renamed" }, // Has PK → update the (already linked) target
      { name: "brand-new" }, // No PK → insert target + create junction
    ],
  },
});
```

For items with a PK: the target record is updated. It must already be linked to this record, otherwise the patch is rejected with `CONFLICT` and no link is created. Link an existing target with `$insert`. For items without a PK: a new target record is inserted and a junction entry is created.

### `$replace` — Replace All Links

```typescript
await tasks.updateOne({ id: 1, tags: { $replace: [{ name: "only-tag" }] } });
```

Clears all existing junction entries for this parent, then creates new ones. An entry carrying the target's PK and other fields replaces that target record, one carrying only the PK links it, and an entry without a PK is inserted as a new row.

## TO Relation Patches

::: tip Over HTTP this needs `@db.depth.limit`
A client may send a nested `@db.rel.to` object only on a table that declares [`@db.depth.limit`](./deep-operations#to-objects) 1 or more.
:::

TO relations don't need operators — send a partial object and the parent is updated directly:

```typescript
await tasks.updateOne({
  id: 1,
  project: { id: 2, title: "Updated Title" },
});
// UPDATE projects SET title = 'Updated Title' WHERE id = 2
```

The nested object always patches the record the **stored** foreign key references. The FK is read inside the transaction. If it is `null`, the patch fails with `FK_VIOLATION`: a TO relation without a target cannot be patched. Two payloads are rejected with `INVALID_QUERY` (HTTP 400), and nothing is written:

- a payload that changes the FK (`projectId: 3`) **and** carries a nested object for the same relation. Re-point first, then patch in a second call. Sending the unchanged FK value is fine.
- a nested object whose own key (`project: { id: 3 }`) names a record other than the referenced one.

::: info Relations of a TO object
A TO object's own relations are written by the related table, with its rules: `project: { tasks: { $insert: [...] } }` inserts a task under the project the stored foreign key references. Its `@db.rel.from` / `@db.rel.via` data takes patch operators, as on the root — a plain array answers `NAV_PATCH_PLAIN_VALUE` (HTTP 400). In a table call `@db.depth.limit` counts no level below a `@db.rel.to` object, over HTTP [it does](./deep-operations#to-objects); the call's [`maxDepth`](./deep-operations#depth-control) caps them.

```typescript
await tasks.updateOne({
  id: 1,
  project: { id: 2, tasks: { $insert: [{ title: "New" }] } },
});
// inserts a task with projectId 2 — the project task 1 references
```

:::

## Nested Write Rules {#nested-write-rules}

These rules apply to every nested write, whether PATCH, PUT, or insert:

- **A `@db.rel.from` / `@db.rel.via` value is an array on insert and replace, an operator object on patch.** Anything else is a validation error: `TYPE_ARRAY` on insert / replace, `NAV_PATCH_PLAIN_VALUE` on patch. Relation data inside a row that a patch's operator creates (a `$insert`, unkeyed `$upsert` or `$replace` item of a `@db.rel.from` relation) cannot be written in either form: the row's own insert refuses it, after the root row's patch — use a separate write for those related rows.
- **Nested phases run only for rows the main write matched.** A patch or replace that matches nothing writes no related rows: a missing record, or a stale `$cas` version. This covers TO, FROM and VIA alike.
- **A nested write only touches rows related to the record being written.** FROM operators only reach this record's children. VIA `$update` / `$upsert` only reach linked targets. A TO patch only reaches the currently referenced record. Violations are rejected (see the sections above) and roll the whole call back on transactional adapters.
- **Nested re-entries get no guard, check or field-visibility predicate.** The `guard`, `check` and `isFieldVisible` [write options](/api/crud#write-guards) apply to the root call only. The related tables' rows are written with the table's own integrity rules. Over HTTP they are refused unless the table declares [`@db.depth.limit`](./deep-operations#depth-limit). A permission layer that must authorize related tables should reject nested payloads up front.
- **TO replace and VIA `$insert` / plain-array replace by PK are not restricted this way:** they may reference (and, for TO / VIA replace, overwrite) any row by its key. Authorizing that is the permission layer's job.
- **An existing VIA target is linked by its stored value**. An entry carrying the target's whole primary key names an existing target; the junction gets the value stored in the field it references, read before anything is written. A different value in the entry answers `INVALID_QUERY`, a missing target `FK_VIOLATION`.
- **Replace and patch link FROM / VIA children by the parent's primary key only**. `@db.rel.from` / `@db.rel.via` children are written through a single-field foreign key to the parent's primary key; any other link (a unique field, a composite parent or target) answers `INVALID_QUERY` before anything is written. A patch addressed by a unique field links them under the stored row's primary key. A replaced `@db.rel.to` object must carry its own primary key and the field the foreign key references.
- **A `@db.rel.via` relation is written through single-field junction foreign keys.** If the junction's foreign key to this table, or to the target, is composite, a nested write through the relation (insert, replace or patch) answers `INVALID_QUERY` (`Nested writes to "<field>" need single-field junction foreign keys`) before anything is written.

- **A relation with no foreign key to this table is refused, never skipped**. Nested data for a `@db.rel.from` whose child has no `@db.rel.FK` referencing this table — or a `@db.rel.via` whose junction lacks one — answers `INVALID_QUERY` before anything is written. The usual cause is a table that `extends` another table and inherits its relations: the compiler warns about each one on the extending table's `@db.table`. Declare such a relation on each table instead of inheriting it: an inherited field cannot be redeclared.
- **Keys are matched the way the database compares them**. Under a case-insensitive collation (MySQL's default, `@db.column.collate 'nocase'`) a nested entry's key `"ABC"` names the stored `"abc"`: an existing VIA target is linked, a FROM child is replaced or patched — not deleted as an orphan of a replace. A key the database itself treats as different stays different.

Every rejection above is raised **before the first write** of the call: the FROM ownership, VIA link and TO foreign-key checks run as a planning step — one read per relation for the whole batch. This holds at every nesting level: the checks the related tables would make when their own turn comes (links that cannot be resolved, a missing VIA target, a foreign key to a missing row on adapters that check them, a relation shape a replace cannot write) run for the whole tree before anything is written. One kind is left to the level that writes it: a foreign key into a table the same call also writes rows in (the record itself, a sibling, an earlier item of the batch) — the row it names may not exist yet, so it is checked when that level is written; on adapters without transactions a missing row there can still leave the levels above it written. Every other rejected nested operation never leaves a partial write, even on adapters without transactions (memory, standalone MongoDB). The planned FROM children are then written through filters that also pin their parent (`{ pk, fk: parentPK }`): a child moved to another record between the plan and the write is never touched, and the call fails with `CONFLICT` (rolled back on transactional adapters).

## Plain Arrays Rejected on PATCH

::: warning
Passing a plain array on a FROM or VIA navigation property during `updateOne` / `bulkUpdate` returns a `400` validation error:

```typescript
// ERROR — plain array on FROM relation
await tasks.updateOne({ id: 1, comments: [{ body: "Hi" }] });

// Error: Cannot patch 1:N relation 'comments' with a plain value
//        — use patch operators ({ $insert, $remove, $replace, $update, $upsert })
```

Plain arrays are only accepted on `replaceOne` (PUT), where they trigger the diff-based sync described in [Deep Operations](./deep-operations). For partial updates, always use explicit operators.
:::

## Combining Operators

Multiple operators on the same field and across multiple fields in one request:

```typescript
await tasks.updateOne({
  id: 1,
  comments: {
    $remove: [{ id: 3 }],
    $update: [{ id: 7, body: "Revised" }],
    $insert: [{ body: "New comment", authorId: 1 }],
  },
  tags: { $insert: [{ name: "reviewed" }] },
  title: "Updated title", // scalar field — updated directly
});
```

Remember: operators execute in order **remove -> update -> upsert -> insert**, not in the order they appear in the object.

::: info Scalar fields alongside operators
You can mix scalar field updates with relational patch operators in the same `updateOne` call. Scalar fields are updated on the main table; relational operators are applied to their respective related tables. All operations run within the same transaction (where the adapter supports transactions).
:::

## Next Steps

- [Deep Operations](./deep-operations) — nested inserts, replaces, and full relation writes
- [Navigation Properties](./navigation) — defining TO, FROM, and VIA relations
- [Update & Patch](/api/update-patch) — single-table patches, embedded arrays, `@db.patch.strategy`
