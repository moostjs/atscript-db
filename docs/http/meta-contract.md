---
outline: deep
description: The exact shape of the /meta response, for a host or a client written in another language.
---

# The `/meta` Contract

This page specifies the response of `GET {path}/meta` exactly, for somebody who writes a server or a client in another language. A **host** is the program that serves a model: a server, or a browser client that answers the requests itself. A `.as` model means the same in every runtime, so every host of it MUST serve, and every client MUST read, what is written here. If you use `/meta` with `@atscript/moost-db` and `@atscript/db-client`, see [Read `/meta`](./meta) instead.

Two layers make up the response:

1. `type` is a **serialized type**. Its format (nodes, `$ref`, `metadata`, references) is defined in the [served types specification](https://atscript.dev/plugin-development/served-types-spec). This page says which annotations and references a database host puts into it.
2. Around it are the **capabilities** of the table: what can be filtered, sorted, searched and written.

A database host serves `/meta` for every table or view controller. `GET {path}/meta/form/:name` serves the input form of an action: a serialized type built by the [same rule](#served-type), without the envelope.

The reference implementation is TypeScript. `@atscript/db/meta` runs in the browser too and exports `serializeMetaType()`, `metaSerializeOptions()`, `applyTerminalRefs()` and `planHostSelect()`. The controllers of `@atscript/moost-db` serve the envelope.

A reader MUST ignore a key it does not know, in the envelope and in a `fields` entry: hosts may add keys.

## The envelope {#envelope}

| Key                     | Type                          | Rule                                                                                                                                                                                                         |
| ----------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`                  | serialized type               | The [served type](#served-type)                                                                                                                                                                              |
| `fields`                | object                        | Logical field path → [field capabilities](#fields)                                                                                                                                                           |
| `primaryKeys`           | `string[]`                    | Logical names of the primary key fields                                                                                                                                                                      |
| `preferredId`           | `string[]`                    | Logical names of the fields that identify a row: the primary key, or a declared unique group                                                                                                                 |
| `versionColumn`         | string, optional              | Logical name of the `@db.column.version` field. Absent when the table has none                                                                                                                               |
| `relations`             | array                         | `{ name, direction, isArray, filterable? }` per relation. `direction` is `"to"`, `"from"`, `"via"` or `"store"`. `filterable: true` when clients may filter by related rows                                  |
| `crud`                  | object                        | Operation → accepted controls, see [`crud`](#crud)                                                                                                                                                           |
| `actions`               | array                         | The declared actions. Their shape is in [Entry in `/meta`](./action-reference#meta-entry)                                                                                                                    |
| `searchable`            | boolean                       | A `$search` without `$index` is answered: by the default text index, or by the fallback over `@db.column.searchable` fields                                                                                  |
| `vectorSearchable`      | boolean                       | A `$vector` search without an index name is answered                                                                                                                                                         |
| `geoSearchable`         | boolean, optional             | The adapter supports geo search and the table declares a geo index                                                                                                                                           |
| `searchIndexes`         | array                         | `{ name, aliases?, description?, type?, isDefault? }` per index; `type` is `"text"` or `"vector"`. Vector indexes are listed only while the server can search them. The fields an index reads are never sent |
| `bucketUnits`           | `string[]`, optional          | Calendar units the adapter groups by. Absent when there are none                                                                                                                                             |
| `aggregateFns`          | `string[]`, optional          | Aggregate functions the adapter runs                                                                                                                                                                         |
| `aggregateExpressions`  | boolean, optional             | Arithmetic in aggregate selections is accepted. The fields it may use have `numeric: true`                                                                                                                   |
| `conditionalAggregates` | boolean, optional             | Aggregates with a condition are accepted                                                                                                                                                                     |
| `distinctFieldLists`    | boolean, optional             | `countDistinct` over several fields is accepted                                                                                                                                                              |
| `aggregateSearch`       | `false`, optional             | Matters where `searchable` is `true`: `$search` and totals do not work in one request, together they are a `400`. Absent: they work together                                                                 |
| `readsByPost`           | boolean, optional             | `/query`, `/pages` and `/geo` also answer `POST` with `{ "q": "…" }`                                                                                                                                         |
| `nestedAggregates`      | boolean, optional             | Two-level aggregates are accepted                                                                                                                                                                            |
| `nullsPlacement`        | `true`, optional              | The placement of `null` in a sort is honoured, the `db.sort.nulls` defaults in `type` included                                                                                                               |
| `offline`               | `"seen"` or `"all"`, optional | Rows of this table [may be kept on the device](#offline)                                                                                                                                                     |
| `emptyValues`           | string, optional              | Only with `offline: "all"`, see [below](#offline)                                                                                                                                                            |

An optional key that is absent means "not supported". A reader MUST treat it so. The one exception is `aggregateSearch`.

## Field capabilities (`fields`) {#fields}

`fields` lists every stored value that is not a nested object, called a leaf, by its logical path (`address.city`), plus the [host-computed fields](#host-computed) of a view. It never lists:

- relations and the paths below them,
- the parent of a nested object (`address`),
- `@db.ignore` fields,
- paths inside a value that is stored as one column.

A path that is not listed is refused in filters and sorts.

Every entry has `sortable` and `filterable`, and both are exact: `sortable: true` if and only if a `$sort` on the path is accepted, `filterable: true` if and only if a comparison on it is accepted. A host MUST keep that equivalence between `/meta` and what it accepts. The reference reads both from one index, so they cannot differ.

| Flag                                                   | When                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `filterable`                                           | The adapter can compare the field; it is not `@db.writeOnly` and not `@db.encrypted`; and on a table with `@db.table.filterable 'manual'` it has `@db.column.filterable`. When the adapter restricts the operators of the field, at least one comparison operator must be left |
| `sortable`                                             | The adapter can sort the field; it is not `@db.writeOnly` and not `@db.encrypted`; and on a table with `@db.table.sortable 'manual'` it has `@db.column.sortable`                                                                                                              |
| `filterOps`                                            | Optional. The operators that are accepted, where `filterable` alone does not say it: `$exists` or `$geoWithin` on a field that is not filterable, or the list of an adapter that restricts them. Absent: `filterable` decides                                                  |
| `writeOnly`                                            | `true` for a `@db.writeOnly` field, see [Sealed fields](#seals)                                                                                                                                                                                                                |
| `encrypted`                                            | `true` for a `@db.encrypted` field                                                                                                                                                                                                                                             |
| `derived`                                              | `true` for a `@db.column.derived` field: computed from the row, a written value is dropped                                                                                                                                                                                     |
| `computed`                                             | `true` for a `@db.compute` column of a view. It says why the field is read-only; sorting and filtering follow the two flags                                                                                                                                                    |
| `hostComputed`                                         | `true` for a `@db.compute.host` field. Its entry is exactly `{ "sortable": false, "filterable": false, "hostComputed": true, "readOnly": true }`                                                                                                                               |
| `readOnly`                                             | `true` for a field that writes cannot set: `derived`, `computed`, `hostComputed`, and the fields a [writable view](#writable-views) declares itself. A host may add it per caller. A write that carries the key drops it                                                       |
| `searchable`                                           | `true` for a field that `$search` reads. Only when `offline` is `"all"`: a client searches its copy in these fields                                                                                                                                                            |
| `indexed`, `geo`, `groupable`, `bucketable`, `numeric` | Optional hints for queries, see [Read `/meta`](./meta)                                                                                                                                                                                                                         |

`derived`, `computed`, `hostComputed`, `readOnly`, `writeOnly` and `encrypted` are present only when they are `true`.

## Operations (`crud`) {#crud}

A key that is present means the operation is allowed. A key that is absent means it is refused or not offered.

- **Reads** (`query`, `pages`, `one`, `geo`) list the names of the controls they accept, without `$`. `filter` stands for conditions on fields.
- **Writes** (`insert`, `update`, `replace`, `remove`) list `[]`. Only `insert` lists `onConflict` when the adapter can skip conflicting rows.
- A read-only controller lists reads only. `geo` is present only when `geoSearchable` is `true`.
- A host may remove keys or controls per caller, see [Permissions](./permissions).

## The served type {#served-type}

`type` is the output of `serializeMetaType(type)`. It serializes the type with `refDepth: 0.5` and the annotation rule below, and then resolves [reference chains](#terminal-refs). A client that builds `/meta` itself, such as a host that runs in the browser, calls the same function and gets the same output.

### Which annotations are kept {#served-annotations}

In every metadata block of the payload (the root, properties, members, shallow targets, type references inside values) a host keeps:

1. every key that does not start with `db.`;
2. every `db.rel.*` key;
3. every key that starts with `db.default`;
4. these keys, unchanged:

   | Used for             | Keys                                                                                                                                                                                                                  |
   | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Checking a write     | `db.json`, `db.encrypted`, `db.patch.strategy`, `db.onUpdate.now`, `db.onUpdate.inc`, `db.column.version`, `db.column.version.token`, `db.column.derived`, `db.writable.create`, `db.writable.update`, `db.writeOnly` |
   | Showing totals       | `db.column.dimension`, `db.column.measure`                                                                                                                                                                            |
   | Finding the endpoint | `db.http.path`, `db.http.offline`                                                                                                                                                                                     |
   | Showing a value      | `db.sort.nulls`, `db.amount.currency`, `db.amount.currency.ref`, `db.amount.minor`, `db.amount.minor.ref`, `db.unit`, `db.unit.ref`, `db.column.precision`                                                            |

5. `db.compute`, served as `true`: the expression is not sent;
6. `db.compute.host`, served as the list of its inputs: `string[]`, and `[]` when it names none.

Every other `db.*` key (names of tables and columns, indexes, view definitions) is dropped.

A host that changes the rule MUST keep the keys of points 2, 3, 5 and 6 and those for checking a write. Without them a client accepts or refuses other writes than the server.

### References {#references}

Every reference carries a shallow target, `{ id, metadata }`. A relation (`@db.rel.to`, `.from`, `.via`, `.store`) holds the structure of its target itself, in place or as a `$ref` to its full node, next to a plain `ref` with `field: ""`. So a client always has the shape of a nested write.

### `db.http.path` {#http-path}

The value is the final public URL and usable as it is: with a leading `/`, without a trailing `/`, the global prefix included.

- **The root** carries the path of the controller that answers the request. When that path has route parameters, the root is left as a target would be.
- **A target** carries the one path under which the same app serves that model, its canonical route. A model that is mounted ambiguously, or only on paths with parameters, carries none.
- **A model the app does not serve** keeps the value written in the `.as` file, if there is one.

How the reference finds the path is in [Routes](./routes#value-help).

### Reference chains and the foreign-key marker {#terminal-refs}

A view field may be declared through a chain: `countryCode: Customer.countryCode`, where `Customer.countryCode: Country.code` has `@db.rel.FK`. Serialized as it is, its `ref` names the next hop, `Customer`. A picker for the value needs the end of the chain, so the host changes `ref`:

- It points at the **last field of the chain**: the first hop whose own field has no further chain. A plain reference (`field: ""`) ends the chain. A hop into a `@db.alias` type, the alias of a join, continues in the aliased table or view.
- When the property or any hop has `@db.rel.FK`, the property gets `"db.rel.FK": true`, unless it has a value of its own.
- A property of type `X.id | null` is served with the reference of its one member that is not `null`.

This applies to every object property of the root, of nested objects and of array elements. It never applies inside the body of a `ref` or below a relation.

```json
"countryCode": {
  "type": { "kind": "", "designType": "string", "tags": ["string"] },
  "metadata": { "meta.label": "Country", "db.rel.FK": true },
  "optional": true,
  "ref": {
    "field": "code",
    "type": { "id": "Country", "metadata": { "db.http.path": "/countries" } }
  }
}
```

A client offers a picker for a property that has `db.rel.FK`, or a `@ui.valueHelp` binding, and a `ref.type.metadata["db.http.path"]`. It reads `{path}/meta` once and then queries `{path}/query` or `{path}/pages`. See [Value-Help Controllers](/adapters/value-help#client-resolution-order).

## Sealed and hidden fields {#seals}

- **`@db.writeOnly`.** The field is in `type` with `"db.writeOnly": true`, and in `fields` with `writeOnly: true`, not sortable and not filterable. It MUST never be in a row that is read. A client shows an input that can only be set, and accepts the field in writes. See [Write-only fields](./write-only).
- **`@db.encrypted`.** Served with `"db.encrypted": true`; the `fields` entry has `encrypted: true`, not sortable and not filterable.
- **A view takes over the seals of its sources.** A column that reads a write-only field, a leaf of a write-only object, or an aggregate over one, is write-only in the view. A column that reads an encrypted field is encrypted in the view. A `@db.compute` column is write-only when one of its operands is. A view never shows a value in another way than the table it reads. A field that a view inherits from its table with `extends` is the table's field, with the table's metadata unchanged.
- **Per caller.** A host may hide a field from a caller. It then removes the field from `type` and `fields` together. It also removes:
  - the search indexes that read a hidden or write-only field, and adjusts `searchable`, `vectorSearchable`, `geoSearchable` and the search controls in `crud`;
  - every [host-computed field](#host-computed) that the caller cannot be served.

  In the reference this is done with [`applyMetaOverlay`](./meta-hooks#applymetaoverlay) and [`hasField`](./field-access#hasfield).

## Writable views: one read model {#writable-views}

A view with `@db.view.writable` extends its `@db.view.for` table and is the read model of that table: one URL and one `/meta`, reads go through the view, writes go to the table. See the [guide](/views/writable-views).

```atscript
@db.view 'ticket_rows'
@db.view.for Ticket
@db.view.joins User, `User.id = Ticket.ownerId`, 'left'
@db.view.writable
export interface TicketRow extends Ticket {
    @meta.label 'Owner name'
    ownerName?: User.name

    @meta.label 'Unread'
    @db.compute.host 'id'
    unread?: number.int
}
```

Every host of the model MUST follow these rules:

- `/meta` serves one type, the view. The inherited fields are the table's fields with all their metadata (`@meta.id`, defaults, version, foreign keys) and can be written.
- The fields the view declares itself (columns of a join, `@db.compute`, `@db.compute.host`) cannot be written. Their `fields` entries have `readOnly: true`. Their metadata in `type` stays as declared: no `"meta.readonly": true` is added.
- `primaryKeys`, `preferredId`, the unique keys that identify a row and `versionColumn` are the table's. `crud` lists the writes. `relations` are those the view inherits from the table.
- A write drops the top-level keys of the view's own fields from each item. The table's validator refuses any other unknown key, as always. A write that returns the stored row returns the row of the view, with the host-computed fields filled.
- The compiler requires the view's own fields to be optional, except `@db.compute` fields, which are [managed by the server](#server-managed). So the body of a write never needs them.

### The row rule {#row-rule}

The rows of a writable view are one to one with the rows of its table. A host MUST refuse a writable view that breaks one of these points. The reference refuses it at startup and before a schema sync; the compiler checks the structure.

1. It is a view whose definition is known: not an external one, and not `@db.view.materialized`.
2. Its `@db.view.for` is a table, not a view.
3. It has no `@db.agg.*` field and no `@db.view.having`.
4. It has no `@db.view.filter`: a row written through the table could disappear from the reads.
5. Every join is `'left'` and matches at most one row. That is so for a [first-row join](/views/joins#first-row-joins), and for a condition that fixes every column of a primary or unique key of the joined table with `=`:
   - the parts of the condition are connected with "and" only; further parts may narrow it;
   - each key column is compared with a field of another table of the view, of the same scalar type and compared in the same way (collation), or with a literal of that type;
   - fields inside JSON values and encrypted fields do not count;
   - a joined view counts only when it is grouped: its key is the columns of its `GROUP BY`;
   - on MongoDB the key fields must also be required, because a unique index over an optional field does not cover missing values.
6. The table has a primary key. The view's primary key has the same names in the same order, and each field reads the table's own column.

A view without `@db.view.writable` is read-only. A controller that writes over it MUST fail at startup.

## Host-computed fields {#host-computed}

`@db.compute.host` declares a field of a view that has no column: the host that serves the view fills it after each read. See the [guide](/views/host-computed). It is allowed on an optional top-level field of a view.

Each line names one **input**: a field of the view, with a column, that the host reads. A bare `@db.compute.host` has no inputs. The inputs name every field whose data the value may reveal.

### Compute the fields {#compute-host}

Every host of the view MUST compute its host fields. The reference refuses to start a controller without an implementation. There is one signature, the type `THostComputeFn` of `@atscript/db/meta`:

```
computeHost(rows, ctx) → void | Promise<void>
ctx.fields: the set of host fields this read serves
```

It fills the `ctx.fields` on `rows` in place, after the read. A host may add its own entries to `ctx`; the reference adds the endpoint, the projection and the controls of the request. How the host reads other data is its own matter.

### Plan a read {#plan-read}

`planHostSelect()` does this. It is a pure function that any host can call.

- A host field MUST never be sent to the database: it has no column.
- **No `$select`:** every host field that the caller can be served is computed. The read stays as it is, since it reads every field, the inputs too.
- **A `$select` that includes:** the host fields it names are served. Inputs that it lacks are added to the read, and removed from the rows after the computation, unless the caller selected them or a path below them. When the caller selected a path below an input, only the selected parts stay. A selection with nothing left to read reads the `preferredId` fields instead, or one other field when there are none, and removes them again. (The reference sends the `preferredId` fields with [every row](./crud#read-response-baseline), so there they stay.)
- **A `$select` that excludes:** every host field that it does not exclude is served. An excluded input is read anyway and removed.
- A host field is served only while the field and all its inputs are visible to the caller; for an object input its whole subtree. When a policy narrows an input, the field is not served. A host field that is not served is removed from the rows.

### Queries {#host-queries}

A host field may only be selected. A filter, `$sort`, `$groupBy`, `$having`, an aggregate, a calendar bucket or a grouped `$select` that names one is refused with HTTP 400, the error code `FIELD_HOST_COMPUTED` and the params `{ field, op }`. The reference computes no host fields for `$count`, for aggregate rows and for the rows of a nested relation.

In `/meta`, `type` serves `db.compute.host` as the list of inputs. A host field that the caller cannot be served, because the field or an input is hidden, is removed from `fields` and from `type`: its list would name a hidden field.

## Rows on the device {#offline}

`offline` says what a client may keep for the time without a network ([Work Offline](./offline)): `"seen"` for `@db.http.offline`, answers that the user has seen; `"all"` for `@db.http.offline 'all'`, also the whole table. A table without a primary key serves `"seen"` at most, and one with `@db.encrypted` fields serves no `offline`.

`emptyValues` tells a client that queries its copy how the database treats an empty value. `"unknown"`, as in SQL: a row without a value matches no `$ne`, `$nin` and `$not` on the field. `"unknown-last"`: and it stands last in an ascending sort, first in a descending one. Absent: it matches them, and stands first.

The answers of `/query`, `/pages`, `/one` and `/geo` have two headers for it:

| Header                   | Value                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Atscript-Offline`       | `seen` or `all`: this answer may be kept. A host MUST leave it out when the answer has rows of another table that has no annotation, for a many-to-many relation also of the junction table |
| `Atscript-Offline-Owner` | A hash of the user the answer is for, if the host knows it. Then `/meta` of every table has it too                                                                                          |

A client MUST NOT keep rows of an answer without the first header. When the second one differs from that of the answers it has kept, it MUST delete them.

## Server-managed fields in client checks {#server-managed}

A client checks a write against the served type with the same rules as the server, see [client-side validation](./client-validation). The rules for a value that is missing:

| Annotation on the field                                                   | Insert                                                                     | Replace                                  |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------- |
| `db.default`, `db.default.increment`, `.uuid`, `.now`, `.store`           | may be missing                                                             | may be missing                           |
| `db.column.version`, `db.column.derived`, `db.compute`, `db.onUpdate.inc` | may be missing                                                             | may be missing                           |
| `db.rel.FK`                                                               | may be missing                                                             | may be missing                           |
| `db.onUpdate.now`                                                         | required, unless it has a default                                          | may be missing                           |
| `db.writable.create`                                                      | required as declared                                                       | may be missing: the stored value is kept |
| `db.writable.update`                                                      | may be missing, and a value is **not checked**: the insert does not set it | required as declared                     |

- A top-level `@meta.id` field stays required in a replace, whatever else it has: it identifies the row.
- The annotation counts on the field itself. For `db.default*` and `db.onUpdate.now` it also counts on the one member of `T | null` that is not `null`. A member of any other union does not make the field server-managed.
- `db.default*` and `db.onUpdate.now` do not count for a field below a tuple or below a union of several types: the server cannot tell which member applies and does not fill it.
- **`readOnly: true` in `fields`** counts in a replace: the field may be missing, whatever its type requires, because the server fills it or keeps the stored value. An object may be missing as a whole when one of its leaves is marked. In an insert the flag changes nothing. The own fields of a writable view may be missing in both, because the compiler makes them optional.

## Value-help controllers {#value-help}

A [value-help controller](./dictionaries) serves a read-only dictionary that is not a database table. Its envelope is the same, reduced:

- `sortable` and `filterable` come from `@ui.dict.sortable` and `@ui.dict.filterable`. They are hints; the server does not enforce them.
- `primaryKeys` and `preferredId` hold the one `@meta.id` field.
- `relations`, `actions` and `searchIndexes` are empty, `vectorSearchable` is `false`, and there is no `geoSearchable`.
- `crud` lists the reads without the controls for aggregates and without `snippet`.

## Caching and language {#caching}

`/meta` differs per caller and per language, so a client MUST NOT cache it by URL alone. The reference sends `Cache-Control: private, no-cache`, `Vary: Authorization, Cookie` and a weak `ETag` over the final bytes. See [Caching and revalidation](./meta#caching).

When the server translates, the texts in `type` and in `actions` are in the language of the request and `type` carries `$i18n`. See [Translations](./i18n).

## JavaScript in `actions` {#js-only}

`actions[].disabled` holds the source of a predicate as text, `(rows) => (boolean | string)[]`: which rows the action is not available for. A client without a JavaScript engine ignores it and uses the `$actions` and `$disabledReasons` that the server sends per row. The server checks the rule itself in any case. The same applies to [other annotations that hold JavaScript](https://atscript.dev/plugin-development/served-types-spec#js-only-metadata).

## Next steps

- [Read `/meta`](./meta): the response from the point of view of an app
- [Served types specification](https://atscript.dev/plugin-development/served-types-spec): the format of `type`
- [Validation specification](https://atscript.dev/plugin-development/validation-spec): how data is checked against it
