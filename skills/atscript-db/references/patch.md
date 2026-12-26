# patch

What `updateOne`, `bulkUpdate`, `updateMany` and HTTP `PATCH` do with numbers, nested objects, lists and nested rows. Related rows in a patch → [relations.md](relations.md#nested-write-integrity).

```ts
import { $inc, $dec, $mul, $insert, $remove, $update, $upsert, $replace } from "@atscript/db/ops"; // plain objects, browser-safe
```

## Field ops

`$inc(n = 1)`, `$dec(n = 1)`, `$mul(n)`: calculated by the database, so parallel calls never lose a change.

- Only on `number` fields, not `decimal` / `long` / text / a `number | null` union. An empty field counts as 0. Not finite → validation error.
- On a whole-number field (`number.int`, `@expect.int`) the amount must be whole: `$inc(0.5)`, `$mul(0.5)` → `FIELD_OP_NOT_INTEGER`.
- **The result must keep** `@expect.min` / `.max` / `.exclusiveMin` / `.exclusiveMax` (`number.int.positive`, `uint8`, … too), checked atomically in the write; an empty field is checked as 0. Outside → `ValidatorError` (`FIELD_OP_MIN`, `FIELD_OP_MAX`, `FIELD_OP_EXCLUSIVE_MIN`, `FIELD_OP_EXCLUSIVE_MAX`, HTTP 400) with the limit, not the result; row unchanged. No filter of your own is needed. Missing row or old `$cas` → `matchedCount: 0`.
- `updateMany`: one row outside refuses the call, no row is changed; a row that changes meanwhile → `CONFLICT`, try again. `bulkUpdate`: path `[1].stock`, transaction undone (memory and standalone MongoDB keep the earlier rows).
- Not on a relation's list item, not inside list items, JSON or encrypted values, tuples, unions.

## Nested objects: `@db.patch.strategy`

| In the patch                          | Object without `merge` (default)                                | Object with `@db.patch.strategy 'merge'`                                              |
| ------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| field with a value                    | set                                                             | set                                                                                   |
| required field missing                | patch REFUSED (`address.line1: Expected string, got undefined`) | keeps its value                                                                       |
| optional field missing or `undefined` | cleared                                                         | keeps its value                                                                       |
| `@db.writeOnly` field missing         | keeps its value                                                 | keeps its value                                                                       |
| `{}`                                  | clears all (refused if one is required)                         | changes nothing                                                                       |
| `null`                                | clears the object                                               | clears the object                                                                     |
| stored object is `null`               | new object                                                      | **only the sent fields are stored, required ones may be missing: nothing refuses it** |
| `$inc` / `$dec` / `$mul` inside       | refused, `FIELD_OP_CONTEXT`                                     | works                                                                                 |
| list operators inside                 | work                                                            | work                                                                                  |

```ts
await users.updateOne({ id: 1, profile: { bio: "…" } }); // profile has 'merge': other fields kept
await users.updateOne({ id: 1, address: { line1: "…", city: "…", zip: "…" } }); // no merge: whole object
```

- `merge` holds for ONE level: an object inside is replaced unless it has the annotation too.
- A `merge` object inside a replaced one keeps its own missing fields: send `{}` to keep it as stored, leave it out or send `null` to clear it.
- Write-only fields are also kept in items of `$update`. An omitted object that contains one stays. Not in a `replaceOne`, nor in `@db.json`. If nothing is stored yet, a required one must be sent.

### Where merge applies

Only where a patch reaches the object by its own path from the top of the row, through objects (`T | null` counts as `T`). Inside list items, tuples, unions, `@db.json` and `@db.encrypted` values it has no effect: the object must be complete and is written whole. The compiler refuses the annotation where it is written directly in such a place; coming along with a shared type it is ignored. `mergeStrategyPaths(type)` (`@atscript/db/validator`) lists the paths for form builders.

`@db.json` values are always sent whole. To change a part often: remove `@db.json`.

## Array ops

```ts
await users.updateOne({
  id: 1,
  tags: $insert(["new"]),
  devices: $update([{ id: "phone", lastSeen: now }]),
  permissions: $remove([{ role: "guest" }]),
  addresses: { $remove: [{ id: "old" }], $insert: [{ id: "home", street: "…" }] }, // several in one object
});
```

A plain list in a patch replaces the stored one.

| Operator          |                                                                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `$insert(items)`  | appends. Skips an item whose KEY is stored, and with `@expect.array.uniqueItems` an equal value (a duplicate inside your own list is refused) |
| `$remove(items)`  | removes every match; the key is enough                                                                                                        |
| `$update(items)`  | changes matches in place, never adds                                                                                                          |
| `$upsert(items)`  | changes matches, appends the others; items must be COMPLETE                                                                                   |
| `$replace(items)` | the whole list; other operators next to it are ignored                                                                                        |

- Order inside one field: remove → update → upsert → insert. An empty field counts as `[]`.
- **Matching**: with `@expect.array.key` (one or several fields) by the key; without a key only a completely equal item matches (property order does not matter), so `$update` has no use there.
- `$update` / `$upsert` REPLACE the matched item (missing optional fields go). With `@db.patch.strategy 'merge'` on the list, `$update` takes the key + changed fields and `$upsert` keeps other optional fields; one level deep.
- Items are validated and normalized like in an insert. Error paths: `items.$update[0].qty`, but `items.0.qty` for `$insert` / `$upsert`.
- Codes: `ARRAY_OP_ON_JSON` (list with `@db.json` / `@db.encrypted` or inside one: send the whole list), `PATCH_KEY_REQUIRED`, `PATCH_FIELD_REQUIRED` (`$update` / `$remove`), `TYPE_ARRAY` (no list and no known operator), `FIELD_OP_CONTEXT` (`$inc` in an item).
- Concurrent operators on one row both count: SQL databases read the list, change it and write it back in a transaction that locks the row; MongoDB patches in place. Long lists with many changes → a table of its own.
- A stored value that is no list → `Cannot apply array patch operators to "tags": its stored value is not an array`, nothing written.

**`updateMany` with list operators**: each row is changed from its own list. MongoDB does it in one statement; elsewhere one `UPDATE` per row in one transaction → [bounded writes](crud.md#many-rows-in-steps) for many rows, and a table without a primary key is refused (`INVALID_QUERY`).

## Typing

`DbPatch<T>` (`PatchOf<T>` in db-client): operators on `number` fields and lists, incomplete objects, `$cas`. The types do not know `@db.patch.strategy` or `@db.json`: an incomplete replaced object or an operator on a JSON list compiles and is refused at run time. `TDbFieldOp`, `TDbArrayOps<E>` for own signatures. Inserts take no operators.

## `@db.depth.limit N` — security guard on nested writes

On the table that is written: how many levels of related rows one insert / replace / patch may contain. Absent = 0. More → `DEPTH_EXCEEDED` (400) before any database access. The limits of the tables below do not count.

| In the payload                                                   | A level?                                                 |
| ---------------------------------------------------------------- | -------------------------------------------------------- |
| list through `@db.rel.from`                                      | yes                                                      |
| `@db.rel.via`: an entry creates or changes a target row          | yes                                                      |
| `@db.rel.via`: all entries only link / unlink                    | no, and nothing below counts                             |
| `@db.rel.to` object in a table call                              | no, and nothing below counts                             |
| `@db.rel.to` object over HTTP, or with `{ countToLevels: true }` | yes: without the annotation send the foreign key instead |

An entry only links when it has the target's primary key and stands in an insert / `$insert` (other fields ignored), in a replace / `$replace` without other fields, or in `$remove`.

- Levels add up (`comments → tags` = 2). Error: `Nested write depth 2 exceeds declared @db.depth.limit 1 at 'items[0].product'`.
- `maxDepth` (call option, default 3, HTTP always 3) counts every level, also `@db.rel.to` objects; both limits apply.
- **Setting it lets API clients write the related tables without the hooks of their controllers** → refuse in `onWrite` or use a permission layer.
- A route of your own that passes a client's body to a table: `{ countToLevels: true }`.

Docs: https://db.atscript.dev/api/patch-rules , https://db.atscript.dev/relations/nested-write-rules
