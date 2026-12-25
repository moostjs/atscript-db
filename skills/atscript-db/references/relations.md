# relations

`@db.rel.FK` declares the foreign key. `@db.rel.to/.from/.via` declare navigation — loaded only when requested via `controls.$with`, filterable with `$some` / `$none`.

## Declaring an FK

```atscript
@db.table 'tasks'
interface Task {
    @meta.id
    id: number

    title: string

    @db.rel.FK
    ownerId: User.id                      // chain ref: type + relation info
}
```

Target must be a chain ref to a `@meta.id` field or a field marked `@db.index.unique`. Optional FKs use `?` — or `ownerId: User.id | null` (same optional FK, always present in the row type). Only `<chain ref> | null` is accepted: `User.id | string` is the "requires a chain reference" error. Placement on a `@db.table`: top level or inside a plain nested object at any depth (checked, required and cascaded by path; `setNull` / `setDefault` write that field only); inside an array item or a `@db.json` field = compile error. An FK that gets there through a named interface (`lines?: Line[]`) or a nested `annotate` entry is not registered as a constraint (no check, cascade or DDL) — a picker marker in `/meta` only.

## Navigation annotations

| Annotation      | Cardinality     | FK location                  |
| --------------- | --------------- | ---------------------------- |
| `@db.rel.to`    | N:1             | This table, own or inherited |
| `@db.rel.from`  | 1:N             | Other table                  |
| `@db.rel.via`   | M:N             | Junction table holds two FKs |
| `@db.rel.store` | `T` 1 / `T[]` N | None — the store correlates  |

```atscript
@db.table 'posts'
interface Post {
    @meta.id
    id: number

    @db.rel.FK
    authorId: User.id

    @db.rel.to
    author: User              // single target

    @db.rel.from
    comments: Comment[]     // other table's FK points here

    @db.rel.via PostTag
    tags: Tag[]      // junction table PostTag
}
```

### Aliases

`@db.rel.to 'assignee'` targets a specific FK when a table has multiple FKs to the same type:

```atscript
@db.rel.FK 'assignee'
assigneeId?: User.id

@db.rel.FK 'reporter'
reporterId: User.id

@db.rel.to 'assignee'
assignee?: User

@db.rel.to 'reporter'
reporter: User
```

## Referential actions

`@db.rel.onDelete` / `@db.rel.onUpdate` accept:

| Action         | Effect                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------- |
| `'cascade'`    | Propagate delete/update to children.                                                        |
| `'restrict'`   | Reject if children exist.                                                                   |
| `'noAction'`   | DB default.                                                                                 |
| `'setNull'`    | Set FK to NULL (every field of the key must accept it: `?` or `\| null`, else build error). |
| `'setDefault'` | Set FK to its `@db.default` value.                                                          |

- Adapters with `supportsNativeForeignKeys(): true` push this to the DB.
- Others emulate via `ApplicationIntegrity`: reads the matching parents, counts children (restrict) / cascades / nulls / sets the literal `@db.default` (refused with `CONFLICT` when that default is missing or being deleted) inside the same transaction, then deletes them — by the filter again, or, when the filter / row scope holds a `$some` / `$none`, EXACTLY those parents by primary key (a `$some` over a cascaded child relation still deletes the parent; no PK → `REL_FILTER_NOT_SUPPORTED`). `onUpdate` is NOT emulated: changing a referenced unique non-PK field leaves the children — update them yourself.
- These writes ignore `@db.writable.create`: a create-only FK is cleared too.
- A required FK missing from an insert / replace (no nested object, default, guard or parent supplied it) → the ordinary required-field `ValidatorError` at the FK, before any write; `validateRows` reports it. The client's insert check still accepts it.

### `@db.rel.store` — navigation without FKs

| #   | Rule                                                                                                                                                                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | ONLY on a table whose adapter has `supportsWithInRead(): true` (reads related rows itself, e.g. a remote service embedding them). Any other adapter — every bundled one — → the table refuses every use: `Relation "x" of "t" has no foreign key; the <Adapter> adapter does not read relations in-read`.         |
| 2   | Loaded with `$with` like any relation (`filter`, `$sort`, `$select` per entry); `@db.rel.filter` / `@db.rel.filterable` accepted.                                                                                                                                                                                 |
| 3   | NEVER written: any value (`null` included, any depth, `$update` / `$upsert` items too) → `NAV_STORE_WRITE` at the field's path (400). Same in `validateRows`, db-client, forms. `updateMany` / `replaceMany` refuse ANY nav value first → `INVALID_QUERY` ("writes the table's own fields only"). Omit the field. |
| 4   | Compile errors: non-`@db.table` host, target not a `@db.table` (or array of one), union, combined with `@db.rel.to` / `.from` / `.via` / `@db.rel.FK`.                                                                                                                                                            |
| 5   | `TDbRelation.direction` / `/meta.relations[].direction` / `ResolvedRelationFilter.kind` = `"store"`. A navigation, not a column (no sync).                                                                                                                                                                        |

## Loading — `controls.$with`

```ts
await tasks.findMany({ controls: { $with: [{ name: "project" }] } });
await tasks.findMany({
  controls: {
    $with: [
      { name: "project" },
      { name: "assignee", controls: { $select: ["id", "name"] } },
      { name: "tags" }, // M:N via junction
    ],
  },
});
```

Dotted names nest: `$with: ["tasks.assignee"]` = `tasks` with `$with: [{ name: "assignee" }]`; the entry's own `filter` / `controls` apply at the LAST level; entries for the same relation merge (first entry's filter/controls win, nested lists concatenate); string shorthand works (`$with: ["tasks"]`). moost-db rewrites `?$with=a.b` into the nested form right after parsing, so checks, seals and row scopes run per level and an unknown segment answers `Unknown relation "b"`. HTTP requests nest at most 4 levels (dotted = nested; `WITH_CLIENT_MAX_DEPTH` from `@atscript/moost-db`, 400 `INVALID_QUERY`); server-side reads have no limit.

Adapters with `supportsNativeRelations(): true` can implement JOIN/`$lookup`-based loading; the default is an application-level batch-loader that fires one query per relation, independent of result-set size. Adapters with `supportsWithInRead(): true` get the whole `$with` tree in the root read and return the related rows in it → [creating-adapters.md](creating-adapters.md). On them: `$skip` / `$limit` inside `$with` (any depth) → `NOT_SUPPORTED` 400; a related table on another store → `NOT_SUPPORTED`; `@db.rel.via` / a nav named like a stored column → table unusable; `table.loadRelations()` → `NOT_SUPPORTED`.

Table resolver: `$with` on a table WITHOUT a resolver (built without `DbSpace`), or whose resolver returns nothing for the target → plain `Error`. `DbSpace` tables have a resolver; MongoDB's own loader skips such a relation instead.

Controls are PER PARENT ROW (every adapter that loads relations through the core — not on in-read adapters, see above): `{ name: "comments", controls: { $sort: { createdAt: -1 }, $limit: 5 } }` = the 5 newest comments of EACH post. FROM / VIA: sort, then `$skip` / `$limit` per parent; VIA `$sort` orders the targets (no `$sort` → junction order); TO: `$skip ≥ 1` / `$limit: 0` → `null`. SQL reads a paged TO / FROM relation with a `ROW_NUMBER()` window → needs SQLite ≥ 3.25, MySQL ≥ 8.0 (MariaDB ≥ 10.2).

Projections: a relation's sub-`$select` accepts array, inclusion-map and exclusion-map forms on every adapter; an inclusion brings the join keys along (a map flagging one `0` — `{ title: 1, authorId: 0 }` — keeps it out; over HTTP the controller does that for a key hidden by `hasField` or `@db.writeOnly`); an exclusion naming one loads the relation and leaves the key out of its rows; excluding EVERY field → `INVALID_QUERY` 400. A parent `$select` that omits the join key (TO: the FK; FROM / VIA: the PK) still loads the relation — the key is read for the join and stripped from the rows.

### Per-relation filter

`@db.rel.filter` hangs a permanent filter on a navigation:

```atscript
@db.rel.from
@db.rel.filter `status = 'open'`
openSubtasks: Task[]

@db.rel.via TicketLabel
@db.rel.filter `TicketLabel.pinned = true and Label.name != 'hidden'`
pinnedLabels: Label[]
```

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | APPLIED at run time on every adapter — in `$with` (ANDed with the `$with` entry `filter`) and in `$some` / `$none` predicates.                                                                                                                                                                                                                                         |
| 2   | Expression syntax uses `and` / `or` / `not` keywords. Refs: the related type (unqualified = related type) and, on `via`, the junction.                                                                                                                                                                                                                                 |
| 3   | `via`: top-level `and` conditions split by side — related-type conditions filter targets, junction conditions filter links. One top-level condition reading BOTH sides (an `or` across them, or a parenthesized group) → compile error; a field-to-field comparison (any relation) → compile error (LSP-visible). Runtime still answers `INVALID_QUERY` as a backstop. |

## Filtering parents by related rows — `$some` / `$none`

`{ ticket: { $some: { status: "open" } } }` / `{ issues: { $none: {} } }` — semantics, NULL-FK rule, limits, `$every` equivalent → [queries.md § Relational predicates](queries.md#relational-predicates--some--none). A `$with` filter narrows the loaded children; a predicate narrows the parents.

`@db.rel.filterable` (flag, nav fields only; else diagnostic) = HTTP opt-in for CLIENT predicates on that relation (`ticket=$some(…)`). Server-side code (direct table calls, `transformFilter`, `actionRowScope`) never needs it. Not in the schema hash. `/meta.relations[].filterable: true`. Gate + overlay → [moost-db.md](moost-db.md#relational-predicates-over-http).

```atscript
@db.rel.to
@db.rel.filterable
ticket?: Ticket
```

## Nested writes (depth-gated)

`@db.depth.limit N` on the **host table** enables nested inserts/replaces/patches into navigation arrays. Without it, nested FROM payloads and VIA entries that create or change a target row error out with HTTP 400, over HTTP also `@db.rel.to` objects; VIA entries that only link an existing row by PK pass. Counting rules → [patch.md § `@db.depth.limit N`](patch.md#dbdepthlimit-n--security-guard-on-nested-writes).

```atscript
@db.table 'posts'
@db.depth.limit 2
interface Post {
    @meta.id
    id: number

    @db.rel.from
    comments: Comment[]
}
```

```ts
await posts.insertOne({
  id: 1,
  title: "...",
  comments: [{ body: "nested comment" }], // depth 1
});
```

Server runs nested writes in the same transaction as the parent; on failure the whole operation rolls back.

Nested-write key linking:

- **Insert linking** (TO / FROM / VIA): each FK field gets the field it REFERENCES in the row AS WRITTEN (after the write guard + defaults + TO phase); PK parts (generated ones included) from the inserted id. The payload's own FK value is OVERWRITTEN. Nested arrays are read after the guard (insert + replace, as patch).
- **Fail closed** → `FK_VIOLATION`, checked before ANY write (TO phase included) when the referenced field is absent from the row — a non-key field only the DB fills (increment, native uuid/now) counts as absent. Exception: a generated PK part the insert does not report (SQLite composite increment, MySQL multi-row) is found after the insert → rolled back.
- **VIA existing target**: an entry with the target's WHOLE PK is linked by its STORED referenced value, read before any write (entry's own differing value → `INVALID_QUERY`; missing target → `FK_VIOLATION`; insert, replace and patch).
- **Every level is pre-checked**: the root write runs, for the WHOLE tree, the checks each nested level would make on its turn — unresolvable links (`FK_VIOLATION`), missing existing VIA targets (`FK_VIOLATION`), FKs to missing rows (application-integrity adapters: memory, Mongo), replace shapes (`INVALID_QUERY`), depth overflow — before ANY write (TO phase included). EXCEPT FKs into tables the same call writes rows in (root, siblings, earlier batch items: the row may not exist yet) — checked when their level writes, so a missing row there can still leave upper levels written on memory / standalone Mongo.
- **No FK to this table = refused**: nested data for a `@db.rel.from` whose child has no `@db.rel.FK` to THIS table (or a `@db.rel.via` whose junction lacks one) → `INVALID_QUERY` before any write. Typical cause: `interface B extends A` with another `@db.table` inherits A's FROM/VIA fields whose FKs reference A — compile warning on B's `@db.table`; `$with` of such a relation on B loads nothing. Fix: declare the relation on each table instead of in the shared base (redeclaring the inherited field is a compile error; a second relation under another name leaves the inherited one warned).
- **Generated string parent key**: FROM children of a parent whose key the DB generates (native `uuid`: PostgreSQL / MySQL) are pre-validated without the FK.
- **Collation-aware key matching**: VIA existing targets, VIA `$update`/`$upsert` link checks, FROM ownership and FROM replace orphans compare keys exactly first, then ask the DB on a miss — under a case-insensitive collation (MySQL default, `nocase`) `"ABC"` names stored `"abc"`. Memory has no collation (code-point keys).
- **Keyed FROM children that are not stored**: PUT arrays, `$replace` and `$upsert` entries whose PK names none of the parent's stored children (exact, or by the DB's collation) are INSERTED with that key. Composite keys holding the parent key (`orderId, lineNo`) included. A PK under ANOTHER parent is a `CONFLICT`. `$update` / `$remove` on a missing key is a no-op; a key that itself names another parent (FK part of the PK) → `CONFLICT`.
- **Replace / patch limits**: FROM / VIA children only via a single-field FK to the parent PK (VIA: and to the target PK) → else `INVALID_QUERY` before any write. Composite junction FKs → `INVALID_QUERY`. Replace TO object must carry its PK and the referenced field (`INVALID_QUERY`, path `nav.field`). Patch addressed by a unique field: nested FROM/VIA written under the stored row's PK.

### Nested-write integrity

A nested write only touches rows related to the record being written. Every rule below is checked as a planning step BEFORE the call's first write (one read per relation for the whole batch) → a rejection never leaves a partial write, even without transactions (memory, standalone Mongo). Planned FROM children are then written through filters pinned to their parent (`{ pk, fk: parentPK }`) — a child re-parented between plan and write matches nothing → `CONFLICT`, rolled back (no in-phase re-checks).

| Payload                                                                                         | Rule                                                                                                                                                    | Violation                                        |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| FROM `$update` / `$upsert` / `$replace` / `$remove` by child PK; `replaceOne` with a FROM array | Only THIS record's children. A PK under another parent (or an orphan) is never re-parented / overwritten; `$replace` never deletes or steals.           | `CONFLICT` (409), path = relation                |
| FROM / VIA `$update`, `$remove` entry                                                           | Must carry the related row's PK (never a unique key). `$remove` on a FROM table without a PK → `NOT_SUPPORTED` (400): use `$replace`.                   | `INVALID_QUERY` (400), path `<rel>.<op>[i].<pk>` |
| VIA `$update` / `$upsert` with target PK                                                        | Target must ALREADY be linked: `$upsert` by PK does not create the link — link an existing target with `$insert`. `$upsert` without PK inserts + links. | `CONFLICT` (409), no link created                |
| TO object on PATCH                                                                              | Patches the row the STORED FK references (read inside the tx). FK `null` → `FK_VIOLATION`.                                                              | —                                                |
| TO object + a changed FK in the same payload                                                    | Rejected — re-point first, patch in a second call. Sending the unchanged FK value is fine.                                                              | `INVALID_QUERY` (400), path = FK field           |
| TO object whose own key names another row (`author: { id: 2 }`)                                 | Rejected.                                                                                                                                               | `INVALID_QUERY` (400), path `<rel>.<pk>`         |
| Any nested phase                                                                                | Runs only for rows the main write MATCHED — missing row or stale `$cas` → no TO / FROM / VIA writes. TO patch on a missing row → `{ matchedCount: 0 }`. | —                                                |

- By design, TO replace, VIA `$insert`, VIA plain-array replace by PK may reference (TO / VIA replace: overwrite) any row by key — authorizing that is the permission layer's job.
- Nested re-entries get neither `guard`, `check` nor `isFieldVisible` ([crud.md](crud.md#post-write-check-check)); only the table's own integrity rules. A permission layer that must authorize related tables rejects nested payloads up front.

## Meta FK ref shape

`GET /meta` serializes the bound type with a fixed `refDepth: 0.5`, independent of `@db.depth.limit` (which governs write acceptance, not serialization). Each FK's `ref.type` is the shallow `{ id, metadata }` shape, carrying the target's `db.http.path` (its canonical route in the serving app; none when ambiguous) so clients can resolve the target endpoint for value-help pickers and lazy-fetch the target's own `/meta` when deeper structure is needed. Nav-prop trees (`@db.rel.from` / `@db.rel.to` / `@db.rel.via`) are not `.ref` nodes and always fully expand in meta regardless — the shape clients need to construct nested-insert payloads is always present.

**Terminal refs.** A prop declared through a reference chain — a view field `code: Issue.code` where `Issue.code: Dict.code` carries `@db.rel.FK`, or a table column / form field declared the same way — serializes with `ref` pointing at the chain's TERMINAL field (`{ field: 'code', type: { id: 'Dict', metadata } }`, still shallow) and gains `db.rel.FK: true` when any hop is an FK (the marker never travels through references at runtime — `passedWhenReferred: false`). Direct FKs and PK targets are unchanged; a chain that passes no FK is re-pointed but not marked; nav subtrees are left alone. Applies to `/meta` and `/meta/form/:name` on every readable controller (`applyTerminalRefs` / `resolveTerminalRef` / `resolveProp` live in `@atscript/db` + `@atscript/db/meta` — browser-safe; `@atscript/moost-db` re-exports them; `serializeMetaType(type)` = the whole `/meta` `type`). The DB layer keeps the first hop (it is the source column); the runtime type is never mutated.

## Composite FK targets

When the target table has a composite PK, declare one FK per key column under the same alias — together they form one composite FK covering the whole key (a single column of a composite PK is a compile error unless it is `@db.index.unique`):

```atscript
@db.rel.FK 'order'
orderId: Order.id

@db.rel.FK 'order'
orderProductId: Order.productId
```

## Self-referential relations

```atscript
@db.table 'categories'
interface Category {
    @meta.id
    id: number

    @db.rel.FK
    parentId?: Category.id

    @db.rel.to
    parent?: Category

    @db.rel.from
    children: Category[]
}
```

## Value-help

`@db.rel.FK` on a **non-table** host (dictionaries, WF forms, bare interfaces) acts purely as a value-help indicator: the UI renders a picker whose URL is the target's published `@db.http.path` (its canonical controller route). All other rules still apply.
