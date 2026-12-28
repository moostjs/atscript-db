# annotations

`@db.*` annotations of `dbPlugin()`. Engine namespaces: `@db.pg.*` → [adapters-postgres.md](adapters-postgres.md), `@db.mysql.*` → [adapters-mysql.md](adapters-mysql.md), `@db.mssql.*` → [adapters-mssql.md](adapters-mssql.md), `@db.mongo.*` → [mongo-annotations.md](mongo-annotations.md). One annotation per line. (I) = above the interface, (F) = above the field.

## Table & column

| Annotation                                                                                  |                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.table 'name'?` (I)                                                                     | table; without a name it is called like the interface                                                                                                                                        |
| `@db.table.renamed 'old'` (I), `@db.column.renamed 'old'` (F), `@db.view.renamed 'old'` (I) | former name for sync. Without it a rename loses the values. Only the field name, also inside an object                                                                                       |
| `@db.table.preferredId.uniqueIndex 'index'?` (I)                                            | a unique index as the id of the row (URLs, `/meta.preferredId`, actions) instead of the primary key; a plain value in `findById` / `/one/x` is then compared only with it. Not inherited     |
| `@db.table.appendOnly` (I)                                                                  | rows are inserted and read, never changed or deleted: everything else `INSERT_ONLY`, on every adapter → [crud.md](crud.md#append-only-tables)                                                |
| `@db.table.ownedBy 'field'` (I)                                                             | whose a row is: rows only through `of(owner)` or `ofAll()`; repeatable → [row-owner.md](row-owner.md)                                                                                        |
| `@db.schema 'x'` (I)                                                                        | PostgreSQL, SQL Server: created by sync. MySQL: another database that must EXIST. SQLite, MongoDB, memory ignore it. Table names must be unique across schemas (sync refuses)                |
| `@db.space 'x'` (I)                                                                         | database of the model in a multi-database app: `modelsBySpace`, `provideDbSpace(db, 'x')`; ignored by `asc db sync`. A view needs its own                                                    |
| `@db.sync.method 'recreate' \| 'drop'` (I)                                                  | what sync does when a change needs a new table: copy or DELETE the rows → [schema-sync.md](schema-sync.md#dbsyncmethod)                                                                      |
| `@db.depth.limit n` (I)                                                                     | levels of related rows one write may contain, default 0 → [patch.md](patch.md#dbdepthlimit-n--security-guard-on-nested-writes)                                                               |
| `@db.http.path 'x'` (I)                                                                     | route of the controller; `/meta` serves the real one                                                                                                                                         |
| `@db.http.offline 'all'?` (I)                                                               | rows a user has seen (`'all'`: the whole table, up to 5,000 rows, needs a primary key) may lie on the device → [db-client.md](db-client.md#offline). Not with `@db.encrypted` fields (error) |
| `@db.table.filterable 'manual'`, `@db.table.sortable 'manual'` (I)                          | HTTP clients filter / sort only by fields with `@db.column.filterable` / `.sortable`. Not for totals, `$with` settings or server code                                                        |
| `@meta.id` (F)                                                                              | primary key, no argument; on several fields = composite. Only top-level fields of the table count                                                                                            |
| `@db.column 'name'` (F)                                                                     | [§ below](#dbcolumn--when-to-use-it)                                                                                                                                                         |
| `@db.column.precision p, s` (F)                                                             | digits of a `decimal` (or `number`); default 10, 2 on PostgreSQL / MySQL / SQL Server, where more digits are ROUNDED without an error; SQLite, MongoDB, memory ignore it                     |
| `@db.column.collate 'binary' \| 'nocase' \| 'unicode'` (F)                                  | [§ Text comparison](#text-comparison)                                                                                                                                                        |
| `@db.column.derived` (F)                                                                    | [§ Derived columns](#derived-columns)                                                                                                                                                        |
| `@db.column.dimension`, `@db.column.measure` (F)                                            | strict totals: only dimensions may be grouped, only measures calculated → [aggregation.md](aggregation.md)                                                                                   |
| `@db.column.version`, `.exempt`, `.token` (F)                                               | [versioning.md](versioning.md)                                                                                                                                                               |
| `@db.sort.nulls 'first' \| 'last'` (F)                                                      | default place of empty values in a sort → [queries.md](queries.md#null-placement--nulls). No effect on required fields (warning)                                                             |
| `@db.json` (F)                                                                              | object as one JSON column → [tables-and-views.md](tables-and-views.md#storage-layout-on-sql-adapters)                                                                                        |
| `@db.ignore` (F)                                                                            | no column, part of the type only: validated and dropped in writes, never read, no filter                                                                                                     |
| `@db.encrypted` (F)                                                                         | [encryption.md](encryption.md)                                                                                                                                                               |
| `@db.writeOnly` (F)                                                                         | HTTP clients can write it, never read, filter, sort, search or address a row by it → [moost-db.md](moost-db.md). Server code sees it                                                         |
| `@db.patch.strategy 'merge'` (F)                                                            | a patch keeps the other fields of the object → [patch.md](patch.md#where-merge-applies)                                                                                                      |
| `@db.writable.create`, `@db.writable.update` (F)                                            | [write-lifecycle.md](write-lifecycle.md)                                                                                                                                                     |

## `@db.column` — when to use it

Only for a column that has another name already (existing table, reserved word, a naming rule of the team): the mapping costs a little per row for the whole table. Code, filters, errors and `/meta` always use the field name. Not on a nested object on SQL (`cannot rename a flattened object field`: name the fields inside); MongoDB renames top-level fields only. To rename a column with data use `@db.column.renamed`.

## Defaults

| Annotation                      |                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `@db.default 'x' \| 0 \| true`  | fixed value; other types as JSON in quotes (`'[]'`). The compiler does not check that JSON: a wrong one makes every insert fail |
| `@db.default.increment start?`  | counted by the database, `number` or `long` (ids `"1"`); primary key only                                                       |
| `@db.default.uuid`              | random UUID, `string`                                                                                                           |
| `@db.default.now`               | time of the insert: ms on a number, ISO text on a `string`                                                                      |
| `@db.default.store`             | assigned by the store of a custom adapter (`nativeDefaultFns()` with `"store"`); bundled adapters refuse the table              |
| `@db.onUpdate.now`              | time of every later write                                                                                                       |
| `@db.onUpdate.inc`              | counts writes from 0; required top-level whole number without a default                                                         |
| type `number.timestamp.created` | `@db.default.now` + never changed after the insert (top level only)                                                             |
| type `number.timestamp.updated` | `@db.default.now` + `@db.onUpdate.now`                                                                                          |

- Filled on insert AND on replace (again: a new UUID, a new time), not in a patch: `updateOne({ audit: { by } })` or `$insert` of a list item is refused when a defaulted field inside is missing. `null` is a value, not "use the default".
- Inside an object only when the object is sent; in each item of a list; NOT inside tuples and unions of objects (the field is required there).
- `@db.onUpdate.*`: set by every update, replace, touch and `updateMany`, a sent value is ignored; an insert keeps a sent value. A patch with nothing else changes nothing. In nested objects set when the write contains the object. List items without `@expect.array.key` never match again. Not set by raw SQL (MySQL: add `@db.mysql.onUpdate`).
- A field by reference (`createdAt: Order.createdAt`) brings no default. MySQL keeps whole seconds → [adapters-mysql.md](adapters-mysql.md).

## Indexes

| Annotation                                                                                                             |                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@db.index.plain 'name'?, 'asc' \| 'desc'?`                                                                            | same name on several fields = one index in field order; **without a name each field gets its own**                                                                                                                                                                                                           |
| `@db.index.unique 'name'?, 'message'?`                                                                                 | same rule. Empty values never collide. Per tenant: one name on both fields. `message` = your text of the `UNIQUE` error, one per index, on any one of its fields; needs the name before it; a change needs no sync. **MySQL compares only the first 255 characters without `@expect.maxLength`** (up to 768) |
| `@db.index.fulltext 'name'?, weight?`                                                                                  | text search; on a whole number: search by number → [search.md](search.md)                                                                                                                                                                                                                                    |
| `@db.index.fulltext.language 'english', 'index'?` (I), `.match 'all' \| 'any', 'index'?` (I)                           | [search.md](search.md)                                                                                                                                                                                                                                                                                       |
| `@db.index.geo 'name'?`                                                                                                | [geo-search.md](geo-search.md)                                                                                                                                                                                                                                                                               |
| `@db.search.vector n, 'cosine' \| 'euclidean' \| 'dotProduct'?, 'index'?`; `.threshold x`; `@db.search.filter 'index'` | [search.md](search.md#vector-search)                                                                                                                                                                                                                                                                         |
| `@db.column.searchable`                                                                                                | `$search` over HTTP without an index → [search.md](search.md#without-an-index)                                                                                                                                                                                                                               |

Index foreign keys yourself (PostgreSQL, SQLite, MongoDB do not).

### Text comparison

Equality, `$in`, unique indexes and groups. Without an annotation MySQL ignores case and accents, SQL Server case (by its collation), all others are exact.

|            | `'binary'`                      | `'nocase'`                        | `'unicode'`              |
| ---------- | ------------------------------- | --------------------------------- | ------------------------ |
| SQLite     | exact                           | ignores case of a–z               | exact                    |
| PostgreSQL | exact                           | ignores case (extension `citext`) | exact, sorts by language |
| MySQL      | exact                           | ignores case and accents          | ignores case and accents |
| SQL Server | exact (trailing spaces ignored) | ignores case                      | ignores case             |
| MongoDB    | exact                           | ignores case                      | ignores case and accents |
| memory     | exact                           | **exact**                         | exact                    |

Sync applies an added or changed annotation (a unique field with now equal values fails). Portable way for emails: `@normalize.lowercase`. MongoDB limits → [adapters-mongo.md](adapters-mongo.md).

### Integer prefix search — `@db.column.searchable 'prefix'` {#integer-prefix-search}

`180` finds 18000–18099. On a whole-number field; as a member of a text index, or alone (HTTP).

```atscript
@db.index.fulltext 'tickets'   // optional: member of the text index
@db.index.unique               // a number member must be indexed (first field) or be the key
@db.column.searchable 'prefix'
@expect.min 10000
@expect.max 39999
code: number.int
```

Digits only (`-18`, `18a`, `007` find nothing); set `@expect.min` / `.max` for codes of one length (one range instead of up to 16); negative numbers are never found. Not on text, fractions, lists. Not taken over by a view field: write it there again.

### Derived columns

`customerId: Order.payload.customer.id` + `@db.column.derived` = one text / number / boolean leaf of a `@db.json` field of the SAME table as its own column that can be filtered, sorted and indexed. The database fills it (MongoDB / memory: the name points into the document); a value of another type or a missing one is `null`, so make it optional. Sent values are dropped, `$inc` refused. Top-level field; no list on the way; not `decimal` / `long`; not with key, foreign key, default, version, encrypted, JSON, write-only, writable, onUpdate or search annotations (fulltext, geo, vector). Without an index SQLite / MySQL calculate it at read.

## Relations

| Annotation (F)                                                                          |                                                                                                     |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `@db.rel.FK 'alias'?`                                                                   | foreign key, type = chain ref to a key or unique field; on a non-table interface only a picker hint |
| `@db.rel.to 'alias'?`, `@db.rel.from 'alias'?`, `@db.rel.via Junction`, `@db.rel.store` | relation fields                                                                                     |
| `@db.rel.onDelete`, `@db.rel.onUpdate`                                                  | `'cascade'`, `'restrict'`, `'setNull'`, `'setDefault'` (not MySQL), `'noAction'`                    |
| `` @db.rel.filter `cond` `` , `@db.rel.filterable`                                      | fixed condition; HTTP clients may use `$some` / `$none`                                             |

→ [relations.md](relations.md)

## Views

| Annotation (I)                                                           |                                                                            |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `@db.view 'name'?`                                                       | view; without `@db.view.for` it is external (exists already, only checked) |
| `@db.view.for Table`                                                     | table or view it starts from                                               |
| ``@db.view.joins Target, `cond`, 'inner' \| 'left'?, `price desc, id`?`` | in order; the 4th value joins only the first row                           |
| `` @db.view.filter `cond` `` , `` @db.view.having `cond` ``              | rows; groups (names of the view, only with totals)                         |
| `@db.view.materialized`                                                  | stored on PostgreSQL, plain view elsewhere                                 |
| `@db.view.writable`                                                      | [writable-views.md](writable-views.md)                                     |
| `@db.alias Table` + `export type X = Table`                              | second name for joins                                                      |

→ [tables-and-views.md](tables-and-views.md). An annotation after the last declaration of a file is ignored without a message: write it above the interface.

### Conditions in back-ticks

`status = 'new'`, `!=`, `<`, `<=`, `>`, `>=`, `in ('a', 'b')`, `not in (…)`, `exists`, `not exists`, `and` / `or` / `not` (no `&&`, `||`, `!`), parentheses; values or another field, no arithmetic. `Order.status` or a bare name of the view's table. Unknown fields are compile errors (paths into lists are not checked). `matches /x/` only in `@db.rel.filter` (and `@db.view.filter` on MongoDB), else the sync fails.

## Aggregation (view fields only)

`@db.agg.sum 'f'`, `.avg`, `.min`, `.max`, `.count 'f'?`, `.countDistinct 'f'`, each with a condition as 2nd value: ``@db.agg.count '*', `status = 'paid'` ``. Fields without `@db.agg.*` are the groups.

- The field's TYPE names the table: `lastOrder?: Order.createdAt` with `@db.agg.max 'createdAt'`; with `number` it is a field of the view's own table.
- `sum` / `avg` over a text is a compile error; over `decimal` / `long` exact text.
- No row: `count` and conditional `sum` 0, everything else `null` → optional field. Over a left join count a field (`@db.agg.count 'id'` typed `Order.id`), not `*`.

## Computed columns (view fields only)

`` @db.compute `paid / orders` ``: `+ - * /`, unary `-`, parentheses, numbers, `coalesce(a, b)` over fields OF THE VIEW (declare `total: Order.total` first). Field type `number`; operands `number` only (no `decimal`, `long`, timestamps, texts, also typed as literals). An operand that may be empty, and every `/`, need an optional field. → [tables-and-views.md](tables-and-views.md#computed-columns)

`@db.compute.host 'input'` = filled by the server → [host-computed.md](host-computed.md).

## Quantity tagging (currency / unit)

`@db.amount.currency 'EUR'` or `.ref 'currencyField'` on a `decimal`; `@db.amount.minor 'EUR'` or `.ref 'currencyField'` on `number.int` / `long` when the number counts the smallest unit (`1999` = 19.99); `@db.unit 'kg'` or `.ref 'unitField'` on `number` / `decimal` / `long`. `.ref` names a text field of the same interface (`db.currencyCode` = 2–10 capitals / digits).

- A total over a `.ref` field needs that field in `$groupBy` (`INVALID_QUERY`; `count` is free).
- `@db.amount.minor`: storage, filters, totals, validation and HTTP all use the stored integer; only a UI moves the point (atscript-ui forms and tables show and take `19.99`; your own has to do it). Digits come from ISO 4217 (`EUR` 2, `JPY` 0, `KWD` 3); a code outside of it needs them: `@db.amount.minor 'BTC', 8`. Read it with `amountOf(metadata)` and `currencyDigits(code)` from `@atscript/db/meta`, never the digits from `Intl` (engines differ).
- HTTP adds the currency / unit field to a `$select` (not inside `$with`: name both).

## Ref-inheritance rule

`email: Customer.email` takes along what describes the VALUE: `@meta.*` (not `@meta.id` / `.required` / `.default` / `.readonly`), `@expect.*`, `@normalize.*`, `@ui.*` (not order / hidden / disabled / exclude, `@ui.dict.*`, `@ui.nav.*`, `@ui.valueLabel`), `@db.amount.currency 'x'`, `@db.amount.minor 'x'`, `@db.unit 'x'`. All other `@db.*` stay behind (indexes, defaults, column names, JSON, encryption, relations, search, `.ref`): write them again. `extends` takes over every field with everything, but nothing that stands above the interface. `export type Admin = User` IS `User`, not a second table.

A form (interface without `@db.table`) made of references restates `@db.json` / `@db.encrypted` on lists and `@db.patch.strategy 'merge'` (the compiler warns).

## Annotate blocks

`annotate T { … }` changes `T`; `export annotate T as U { … }` makes a copy (same table). Checked as if written at the fields, except nested entries (`address.city`), which are only applied. Annotations that need each other (a foreign key and its `@db.rel.to`) must stand in one block; `@db.rel.from` does not see a foreign key added to the other interface by a block.

Value help: `@db.rel.FK`, or `@ui.valueHelp Dict, 'code'` / `@ui.valueHelp.distinct` of `@atscript/ui`; a foreign key plus `@ui.valueHelp` to a view gives the check and a better list. The filter of a value help protects nothing.

Types: `db.geoPoint` `[lng, lat]`, `db.vector` `number[]`, `db.currencyCode`. Docs: https://db.atscript.dev/adapters/annotations
