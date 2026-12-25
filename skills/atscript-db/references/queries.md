# queries

`{ filter?, controls? }` for `findMany`, `findOne`, `count`, `findManyWithCount`, searches; the same filters in `updateMany` / `deleteMany`. Totals → [aggregation.md](aggregation.md). URL form → [http-query-syntax.md](http-query-syntax.md).

```ts
const rows = await tasks.findMany({
  filter: {
    status: { $in: ["open", "blocked"] },
    $or: [{ priority: { $gte: 3 } }, { dueAt: { $lt: Date.now() } }],
  },
  controls: {
    $sort: { dueAt: 1 },
    $limit: 20,
    $select: ["id", "title"],
    $with: [{ name: "project" }],
  },
});
```

A query that cannot work throws `DbError("INVALID_QUERY")` before it reaches the database; `errors[0].path` = the field or control.

Types: a typed table's controls are closed (a misspelled one is a compile error, in `$with` entries too); plain JavaScript ignores unknown controls. Only one of `$and` / `$or` / `$not` per object compiles: wrap them in `$and`. Generic code passes `DbReadQuery<any, any>`.

## Filter operators

| Operator                                               |                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `{ f: v }`, `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte` | comparisons; several operators on one field must all hold                |
| `$in`, `$nin`                                          | list of values                                                           |
| `$regex`                                               | `/^al/i` or `"/^al/i"` or `"^al"` → [§ Text](#text-case-and-patterns)    |
| `$exists: true \| false`                               | has a value: `null` ≡ missing; `""`, `0`, `false`, `[]`, `{}` are values |
| `$size: n`                                             | list length → [§ Array fields](#array-fields--containment--size)         |
| `$geoWithin`                                           | → [geo-search.md](geo-search.md)                                         |
| `$some`, `$none`                                       | related rows → [§ below](#relational-predicates--some--none)             |
| `$and: []`, `$or: []`, `$not: {}`                      | no `$nor`: `$not` around `$or`                                           |

Nothing else exists (`$like`, `$contains`, `$between`, `$startsWith`, `$all`, `$elemMatch`, field-level `$not` → `INVALID_QUERY`). A comparand is one value: `{ status: ["a", "b"] }` → use `$in`. `{ address: { city: "x" } }` → use `"address.city"`. Empty `$or: []` / `$in: []` finds nothing, empty `$and: []` / `$nin: []` everything.

## Empty fields

- `{ note: null }` = empty, `{ note: { $ne: null } }` = has a value; same on every adapter.
- **`$ne`, `$nin`, `$not` on an optional field differ per database**: SQL leaves rows without a value OUT, MongoDB / memory return them. Say what you mean: `{ $or: [{ note: { $ne: "x" } }, { note: null }] }` or `{ note: { $nin: ["x"], $ne: null } }`.
- **No `null` inside a list**: on SQL `$in: ["a", null]` never finds empty rows and `$nin: ["a", null]` finds nothing.
- **`undefined` means "is empty", not "no condition"**, on every adapter, in `deleteMany` too. Leave the key out.
- Reading: `null` on SQL, missing on MongoDB / memory → `row.note == null`.
- Whole optional object: `{ address: null }` / `$exists` = none / some of its fields has a value.

## Text: case and patterns

- `"ada"` finds `"Ada"` only on MySQL (its default collation ignores case AND accents, also in unique indexes). Elsewhere text is exact. One rule everywhere: `@db.column.collate` ([annotations.md](annotations.md)), or store one form with `@normalize.lowercase` (equality values are normalized too, `$regex` and ranges are not).
- `$regex`: SQLite knows only `^`, `$`, `.`, `.*` and escaped characters (`[ab]`, `a|b` → `INVALID_QUERY`) and always ignores the case of a–z. MySQL: full syntax, the collation decides about case, flag `i` has no effect. PostgreSQL, MongoDB, memory: full syntax, case matters unless `i`. `g` / `y` are dropped; a `RegExp` inside `$in` or a range is refused.
- `$regex` on a whole-number field matches its digits (full scan); refused on `decimal`, `long`, timestamps, fractions.

## Value types

A value must fit the declared type, else `INVALID_QUERY`. Values from URLs and JSON may be text; the TypeScript types are stricter (`decimal` / `long` only text, timestamps only numbers).

| Field                                                                       | Accepts                                                                                                                  |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `number`                                                                    | finite number, numeric text                                                                                              |
| whole number (`number.int*`, `@expect.int`, counted key, a count in a view) | whole number, also as text; `5.5` refused                                                                                |
| `number.timestamp`                                                          | epoch ms or `Date`; ISO text refused                                                                                     |
| `decimal`                                                                   | numeric text or number; compared BY VALUE                                                                                |
| `long`                                                                      | integer text, `bigint`, safe integer; by value; outside int64 refused                                                    |
| `boolean`                                                                   | `true` / `false` / `1` / `0`; not `"true"`                                                                               |
| `string`, literals                                                          | text; a number / boolean becomes its text (`1.0` → `"1"`: send codes as text). Union members are not checked at run time |
| union                                                                       | what one member accepts. A number in `string \| number` is stored as text; `5` and `"5"` both find it                    |
| tuple, `db.geoPoint`, `@db.json` object (MongoDB / memory)                  | the whole value under `$eq`, `$ne`, `$in`, `$nin`; key order does not matter                                             |

`decimal` / `long` are strings in JS, compared, sorted, grouped and unique by value (`"1.0"` = `"1.00"`, `"9"` < `"10"`), but read back as the engine's text: compare in app code with `compareExact` / `exactKey` (`@atscript/db/meta`), never `===`. Not usable in `$inc` or expressions. Inside lists and `@db.json` they are plain text.

`$limit` / `$skip`: whole numbers ≥ 0 (not text); `$limit: 0` = no rows. Values per statement: 32,766 on SQLite, 65,535 on PostgreSQL / MySQL: split a longer `$in` (raw driver error otherwise).

## Array fields — containment + `$size`

| #   | Rule                                                                                                                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | MongoDB / memory only. SQL stores a list as one JSON column: only a sole `$exists` passes. Need it on SQL → a table of its own and `$some`.                                                                              |
| 2   | An operator matches when SOME element does; `$ne` / `$nin` = no element does (also empty or missing lists). The operand is ONE element, never a list.                                                                    |
| 3   | Operators are tested independently: `{ s: { $gt: 10, $lt: 20 } }` matches `[5, 25]`.                                                                                                                                     |
| 4   | `$size: n`: whole number, lists only (not a point, not a list inside a list of objects); a missing list never matches. Empty or missing: `{ $or: [{ tags: { $exists: false } }, { tags: { $size: 0 } }] }`. No URL form. |
| 5   | List of objects: `{ "lines.sku": "A1" }` works on MongoDB; memory accepts it and finds NOTHING.                                                                                                                          |

## Path guard

| Path                                                                 | Result                                                                                                                                  |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| physical name (`address__city`, a `@db.column` name)                 | unknown field: logical names only                                                                                                       |
| field inside `@db.json` / a list                                     | SQL: refused; MongoDB / memory: allowed                                                                                                 |
| `@db.json` / list column in a filter                                 | SQL: only a sole `$exists`                                                                                                              |
| `@db.json`, list, whole object in `$sort`; whole object as comparand | refused on every adapter (`FIELD_NESTED_OBJECT`)                                                                                        |
| whole object (`address`)                                             | `$select` and null tests only                                                                                                           |
| `"assignee.name"` over a relation                                    | refused: `$some` to filter, `$with` to load; sort by it only through a view                                                             |
| encrypted field                                                      | filter `ENC_FIELD_FILTER` (`$exists` too), sort `ENC_FIELD_SORT`; a part of it in `$select` → `FIELD_ENCRYPTED`: select the whole field |

Holds for reads, totals, `updateMany`, `deleteMany` and filters added on the server.

## Relational predicates — `$some` / `$none`

Filter rows by their RELATED rows, on the relation field:

```ts
await issues.findMany({
  filter: { ticket: { $some: { status: "open", teamId: { $in: teams } } } },
});
await tickets.findMany({ filter: { issues: { $none: {} } } }); // has no issues
await issues.findMany({ filter: { ticket: { $some: { team: { $some: { name: "Core" } } } } } }); // 2 hops
```

| #   | Rule                                                                                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Related rows = exactly those `$with` loads (`@db.rel.filter` included). Same for to / from / via. `$some: {}` = has any, `$none: {}` = has none.                                                                                                                            |
| 2   | Empty foreign key = no related row: `$some` false, `$none` TRUE. Exclude with `ticketKey: { $ne: null }`.                                                                                                                                                                   |
| 3   | Field names inside are those of the related table; one relation per level; not next to a comparison on the same key. Error paths carry the relation (`ticket.note`).                                                                                                        |
| 4   | One `$some` with two conditions asks for ONE row that fits both; else two filters in `$and`.                                                                                                                                                                                |
| 5   | No `$every`: `{ nav: { $none: { $not: F } } }` (+ `$some: {}` to require one). With optional fields spell the empty case out: `$none: { $or: [{ s: { $ne: "x" } }, { s: null }] }`.                                                                                         |
| 6   | In every read, search, `aggregate()` row filter (never `$having` or a `$where` of one total), `$with` filters, `updateMany` / `replaceMany` / `deleteMany`, `scope`. Over HTTP only with `@db.rel.filterable` ([moost-db.md](moost-db.md#relational-predicates-over-http)). |
| 7   | At most 4 levels and 16 predicates per filter, server-added ones included (HTTP clients: 3 and 8). A many-to-many of a table to itself → `INVALID_QUERY`.                                                                                                                   |
| 8   | `REL_FILTER_NOT_SUPPORTED`: related table in another database, table not made by a `DbSpace`, custom adapter without `supportsRelationFilters`.                                                                                                                             |
| 9   | A `$with` filter narrows the loaded children, a predicate narrows the parents: combine both if you want both.                                                                                                                                                               |
| 10  | Index the foreign key on the child table and both keys of a junction (only MySQL does it by itself).                                                                                                                                                                        |

## Controls

| Control                                                                    |                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$select`                                                                  | `["id", "address.city"]` or `{ embedding: 0 }`. A literal list narrows the row type; the primary key is NOT added; a `string[]` variable does not compile. `[]` = all fields; leaving out every field is refused. Leaving out a field inside a list / JSON value that holds a sealed field drops the whole value |
| `$sort`                                                                    | `{ dueAt: 1, id: -1 }`; another shape (`"id"`, `{ id: 2 }`, `{ id: undefined }`) → `INVALID_QUERY`                                                                                                                                                                                                               |
| `$nulls`                                                                   | [§ below](#null-placement--nulls)                                                                                                                                                                                                                                                                                |
| `$skip`, `$limit`                                                          | sort when you use `$skip`; for deep pages filter by the last row seen                                                                                                                                                                                                                                            |
| `$with`                                                                    | `[{ name, filter?, controls? }]` or `["project", "tasks.assignee"]`; paging applies per parent row → [relations.md](relations.md#loading--controlswith)                                                                                                                                                          |
| `$rank`, `$fuzzy`, `$snippet`, `$threshold`                                | searches → [search.md](search.md)                                                                                                                                                                                                                                                                                |
| `$minDistance`, `$maxDistance`                                             | [geo-search.md](geo-search.md)                                                                                                                                                                                                                                                                                   |
| `$groupBy`, `$having`, `$rowOrder`, `$count`, `$from`, `$search`, `$index` | `aggregate()` only. In `findMany()` an aggregate entry of `$select` is ignored, a bucket or expression refused                                                                                                                                                                                                   |

`$page` / `$size` (`/pages`) and `$actions` exist over HTTP only.

## NULL placement — `$nulls`

`controls: { $sort: { closedAt: -1 }, $nulls: { closedAt: "last" } }`, URL `$sort=-closedAt:last`, or `@db.sort.nulls 'last'` in the model.

- Without it: PostgreSQL puts empty values last ascending / first descending; SQLite, MySQL, MongoDB, memory the other way round. Totals treat empty as smallest everywhere.
- `first` / `last` hold in both directions. The explicit entry wins over the model. Unknown field → refused; a field not in `$sort` → ignored; on a required field dropped (index kept).
- Asking for something else than the database's own order costs the index on PostgreSQL (unless the index has the same `NULLS` order), MySQL and MongoDB, not on SQLite.
- Custom adapter without `supportsNullsPlacement()`: `$nulls` → `INVALID_QUERY`, the annotation is ignored.

## Ties — primary-key tie-breaker

The missing primary-key fields are appended to `$sort` in the direction of the LAST key (`{ status: 1, total: -1 }` → `…, id: -1`), so pages never repeat or skip a row. Not when the sort already covers the primary key or a unique index of required fields. Holds for `findMany`, `findOne`, `findManyWithCount`, a text search with `$sort`, `$with` with `$sort`; not for totals, nor a view without `@meta.id` on its own field.

Without `$sort` there is no order at all (searches have their own). Over HTTP `/pages` sorts by primary key then, `/query` does not.

Docs: https://db.atscript.dev/api/filters , https://db.atscript.dev/api/filter-values
