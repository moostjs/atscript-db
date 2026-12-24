---
outline: deep
---

# Tables & Fields

<!--@include: ../_experimental-warning.md-->

Atscript lets you define database tables directly in `.as` files. Each table is an interface annotated with `@db.table` — the fields become columns, and annotations control how they map to the underlying database.

## Declaring a Table

Add `@db.table` to an interface to make it a database table:

```atscript
@db.table 'users'
export interface User {
    @meta.id
    id: number

    name: string
    email: string
    bio?: string
}
```

The string argument sets the physical table name in the database. Optional fields (marked with `?`) and `T | null` fields become nullable columns — see [Nullable and Union Fields](/api/storage#unions).

If you omit the name, the interface name is used directly:

```atscript
@db.table
export interface User { ... }
// Table name: "User"
```

Providing an explicit name is recommended — it gives you control over casing and pluralization regardless of how you name your interface.

## Primary Keys

Mark the primary key with `@meta.id`:

```atscript
@db.table 'tasks'
export interface Task {
    @meta.id
    id: number

    title: string
    done: boolean
}
```

The `@meta.id` annotation takes no arguments. Every table should have at least one primary key field. `@meta.id` only marks the field as the primary key — it does **not** generate values on its own. Add `@db.default.increment` (numeric, auto-incrementing) or `@db.default.uuid` (random UUID string) when you want the database to populate the key for you. See [Defaults & Generated Values](/api/defaults).

When a `number` field is the primary key, SQLite stores it as `INTEGER` rather than the default `REAL` so it can act as the table's row id.

Only the table's own top-level fields form its key. A `@meta.id` inside an embedded object — an inline object, a type used as a field type (even one that is a `@db.table` itself), a `@db.json` object or an array item — identifies that object, not the row, and is ignored for the host's key.

```atscript
interface OrderLine {
    @meta.id
    lineId: string
    qty: number
}

@db.table 'orders'
export interface Order {
    @meta.id
    id: number          // the primary key: id alone

    line: OrderLine     // line.lineId is a plain column
}
```

## Composite Primary Keys

When multiple fields are annotated with `@meta.id`, they form a composite primary key. This is common for junction tables in many-to-many relationships:

```atscript
@db.table 'task_tags'
export interface TaskTag {
    @meta.id
    taskId: number

    @meta.id
    tagId: number

    assignedAt?: number.timestamp.created
}
```

Here, the combination of `taskId` and `tagId` uniquely identifies each row. Neither field alone is unique — only the pair together serves as the key.

### Composite Key Operations

All CRUD operations work with composite keys. For programmatic usage, pass an object with all key fields:

```typescript
// Find by composite key
const entry = await taskTags.findById({ taskId: 1, tagId: 2 });

// Delete by composite key
await taskTags.deleteOne({ taskId: 1, tagId: 2 });

// Replace by composite key (all fields required)
await taskTags.replaceOne({ taskId: 1, tagId: 2, assignedAt: Date.now() });

// Update by composite key (partial)
await taskTags.updateOne({ taskId: 1, tagId: 2, assignedAt: Date.now() });
```

Providing only some key fields results in a `400` error for operations that require the full key (findById, deleteOne, replaceOne, updateOne). For `findMany`, partial key fields act as regular filters.

A key part given as text (`findById({ taskId: "1", tagId: "2" })`, what a URL carries) is read as its field's type, and a value the field cannot hold finds nothing — see [how key parts are read](/http/crud#get-one).

::: tip HTTP usage
See the [HTTP CRUD endpoints](/http/crud#get-one) for how composite keys map to URL query parameters.
:::

## Field Types

Atscript types map to database column types automatically:

| Atscript Type  | SQLite                | PostgreSQL                                                      | MySQL                    | MongoDB       |
| -------------- | --------------------- | --------------------------------------------------------------- | ------------------------ | ------------- |
| `string`       | TEXT                  | TEXT / VARCHAR                                                  | VARCHAR / TEXT           | string        |
| `number`       | REAL (INTEGER for PK) | DOUBLE PRECISION (BIGINT with `@db.default.increment` / `.now`) | DOUBLE (INT for PK)      | number        |
| `decimal`      | REAL                  | NUMERIC(p,s)                                                    | DECIMAL(p,s)             | Decimal128    |
| `long`         | INTEGER               | BIGINT                                                          | BIGINT                   | Long (Int64)  |
| `boolean`      | INTEGER (0/1)         | BOOLEAN                                                         | TINYINT(1)               | boolean       |
| Arrays         | TEXT (JSON)           | JSONB                                                           | JSON                     | native array  |
| Nested objects | Flattened columns     | Flattened columns / JSONB                                       | Flattened columns / JSON | native object |

Semantic subtypes like `string.email`, `number.int`, and `number.timestamp` map to the same base column types. They carry meaning for validation and code generation, but the storage type follows the base type.

### Exact numbers: `decimal` and `long` {#exact-numbers}

A plain `number` is a JS double: integers are exact up to 2^53 and fractions are binary (`0.1 + 0.2` is not `0.3`). For values that must stay exact, declare one of the **exact kinds** — both are **strings in JS**, so they pass through JSON without loss:

```atscript
@db.table 'ledger'
export interface Entry {
    @meta.id
    @db.default.increment
    id: long                 // "9223372036854775807" at most

    @db.column.precision 18, 2
    amount: decimal          // "12345678901234567.89"
}
```

| Rule                                                       | `decimal`                                                                                                                                                                                         | `long`                                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| JS value                                                   | a string such as `"12.50"`                                                                                                                                                                        | a string such as `"9007199254740993"`                                                                                        |
| Written                                                    | as given — validated decimal text, never rewritten                                                                                                                                                | canonical integer text only: `0` or `-?[1-9]\d*` within [-2^63, 2^63-1] (no `+`, no leading zeros; a JSON number is refused) |
| Read                                                       | **the engine's own text, untouched** — PostgreSQL / MySQL answer the column's scale (`"12.50"` from a `NUMERIC(10,2)`), MongoDB and memory the text as written, SQLite its `REAL`'s shortest text | the integer's text on every adapter                                                                                          |
| Compared, sorted, grouped, unique                          | by value on every adapter: `"10" > "9"`, `"1.0"` = `"1.00"`                                                                                                                                       | by value                                                                                                                     |
| Arithmetic (`$inc`, query-time expressions, `@db.compute`) | refused                                                                                                                                                                                           | refused                                                                                                                      |

- **Equal values may read with different text.** `"1.0"` and `"1.00"` are one value (one group, one unique key, equal in a filter), but each adapter reads the text it stores — compare decimals by value in app code (a decimal library, or [`compareExact`](#exact-helpers)), never as strings.
- **SQLite keeps a decimal as a `REAL`** (a double): it reads back the nearest double's shortest text — exact to 15 significant digits. A `long` is an `INTEGER`, exact over the whole 64-bit range.
- **Inside a JSON value** (an array, a `@db.json` object) a decimal or long is that JSON's own text, on every adapter: not compared by value, not converted on read.
- `number.int.int64` stays a JS number (exact to 2^53) — the type for ids and counters a JS number holds. Use `long` beyond that, or for a model shared with a language whose `long` / `int64` is 64-bit (Java, Python).

Use `@db.column.precision` to control a decimal column's precision and scale — see [Indexes & Constraints](/api/indexes#column-precision). Filters: [Value Types](/api/queries#value-types); aggregates: [Exact aggregates](/api/aggregation#decimal-aggregates).

#### Helpers {#exact-helpers}

`@atscript/db` and the browser-safe `@atscript/db/meta` export the helpers the adapters use:

```typescript
import { canonicalLong, compareExact, exactKey } from "@atscript/db/meta";

canonicalLong(" +007"); // "7" — undefined when it is no int64
compareExact("10", "9"); // > 0 — by value, at any length
compareExact("1.0", "1.00"); // 0
exactKey("1.50"); // "1.5" — a value identity, for maps and sets
```

`toDecimalString(value)` writes a number, bigint or engine decimal object (`Decimal128`) as plain decimal text (no exponent).

Nested objects and arrays have special storage modes — see [Storage & Nested Objects](/api/storage) for details.

`table.jsonParents` lists the logical paths the adapter stores as **one** JSON column — `@db.json` fields and arrays on the SQL adapters. The engine cannot address a sub-path of such a column in a projection, filter or sort, so a permission layer treats it atomically (visible whole or not at all). Navigation fields are never listed; document adapters (MongoDB) list none, since they store nested values natively.

## Custom Column Names

Override the physical column name with `@db.column`:

```atscript
@db.column 'email_address'
email: string
// Column in DB: email_address
// Field in code: email
```

::: tip When to use `@db.column`
Reach for `@db.column` when you need a custom physical name — typically to map to a legacy schema or to satisfy an external naming convention. If you control the schema, prefer naming your Atscript fields to match the desired column names so no remapping is needed.
:::

For nested objects that are flattened, the parent prefix is prepended automatically. If you rename a parent field, all its flattened children reflect the new prefix.

Document storage (MongoDB) renames **top-level** fields only: a `@db.column` on a nested field is ignored there, and the field keeps its logical path — see [MongoDB → Renamed Fields](/adapters/mongodb#renamed-fields).

## Excluding Fields

Use `@db.ignore` to keep a field in the type but exclude it from the database:

```atscript
@db.table 'users'
export interface User {
    @meta.id
    id: number

    name: string

    @db.ignore
    displayName?: string
    // Exists in TypeScript types, no column in DB
}
```

An ignored field may have any type — an object, a `@db.table` interface, an array of one. It is one value with no column: annotations inside its type are inert (no column, index or relation comes from them), and no query control can address a path below it (`INVALID_QUERY`).

A write may name an ignored field, at any depth — inside a nested object, a `@db.json` value or an array item too. It is validated, then dropped before anything reaches the database, field operators (`$inc`, …) included. A patch that names nothing else is an empty patch.

An ignored field cannot also be a primary key — `@db.ignore` and `@meta.id` on the same field is an error.

## Preferred Identifier

By default, `findById` and `deleteOne` resolve scalar ids against the primary key and every **single-field** unique index, and object ids against the primary key plus compound unique indexes. If you want a non-PK unique index (such as `slug` or `email`) to be the canonical "id" for a table, add `@db.table.preferredId.uniqueIndex`:

```atscript
@db.table 'posts'
@db.table.preferredId.uniqueIndex 'by_slug'
export interface Post {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'by_slug'
    slug: string

    title: string
}
```

```typescript
await posts.findById("hello-world"); // resolves against slug
await posts.findById({ id: 42 }); // PK still works
```

With an explicit preferred identifier, scalar ids are routed **only** to the preferred field (deterministic) — they do not fall back to other single-field unique indexes. Pass the argument-less form when the table has a single unique index group; the name is required only when there are multiple.

### Hiding a unique key per request

When a caller must not see a unique-indexed field (a per-request read scope), don't let that field address rows either — `findById`-style lookups would answer "a row with this value exists". Pass the visibility predicate and the id resolves as if that unique index did not exist:

```typescript
const visible = (path: string) => path !== "email";

table.identificationsVisibleTo(visible); // PK + visible unique indexes only
table.resolveIdFilter("a@x.test", { isFieldVisible: visible }); // null — email is not an id
await table.deleteOne("a@x.test", { isFieldVisible: visible }); // { deletedCount: 0 }
await table.updateOne({ email: "a@x.test", name: "X" }, { isFieldVisible: visible }); // throws: missing PK
```

Primary-key, `preferredId` and `@meta.id` fields always count as visible. `updateOne` / `replaceOne` apply the predicate only when the payload lacks its primary key (the unique-index fallback). The moost-db controllers pass it automatically from [`hasField`](/http/customization#hasfield).

::: tip Inherited unique indexes
The `@db.index.unique` group may sit on a field the table inherits through `extends`. `@db.table.preferredId.uniqueIndex` itself goes on the interface that carries `@db.table`: annotations on an interface are not inherited.
:::

## Filter & Sort Gating

By default every column can be filtered or sorted via the auto-generated REST controller. To lock that down, switch the table to manual mode and opt fields in explicitly:

```atscript
@db.table 'users'
@db.table.filterable 'manual'
@db.table.sortable 'manual'
export interface User {
    @meta.id
    id: number

    @db.column.filterable
    @db.column.sortable
    email: string

    // not exposed to ?filter= / ?sort=
    passwordHash: string
}
```

The HTTP layer rejects any filter or sort against a non-allowed column with `400`. This is purely a controller-level concern — the programmatic table API is unaffected.

## Database Schemas

Assign a table to a schema or namespace with `@db.schema`:

```atscript
@db.table 'users'
@db.schema 'auth'
export interface User {
    @meta.id
    id: number
    name: string
}
// Full table path: auth.users
```

This is useful for organizing tables into logical groups, particularly with databases that support schemas natively (like PostgreSQL). SQLite adapters typically prefix the table name.

On PostgreSQL, schema sync creates the namespace automatically (`CREATE SCHEMA IF NOT EXISTS`) before creating the table — a fresh database needs no manual schema provisioning.

## Rename Tracking

When you rename a table or column, the schema sync system needs to know the old name to perform a rename migration rather than dropping and recreating:

```atscript
@db.table 'team_members'
@db.table.renamed 'users'
export interface TeamMember {
    @meta.id
    id: number

    @db.column.renamed 'name'
    fullName: string

    email: string
}
```

- `@db.table.renamed 'users'` — tells sync that this table was previously called `users`
- `@db.column.renamed 'name'` — tells sync that `fullName` was previously called `name`

These annotations are consumed during [Schema Sync](/sync/) and can be removed after the migration has been applied to all environments.

## What the Generated Class Tells TypeScript {#generated-class}

The `.d.ts` that Atscript writes for a table or a view (`@db.table`, `@db.view`, `@db.view.for`) has extra static members. They are how `$select`, `$sort`, filters and `$with` are checked while you type. They exist only in the `.d.ts`, not at run time: read them as types.

```atscript
@db.table 'tasks'
export interface Task {
    @meta.id
    id: number

    title: string

    place?: {
        city: string
    }

    @db.rel.FK
    ownerId: User.id

    @db.rel.to
    owner?: User

    @db.rel.from
    notes: Note[]

    @db.column.version
    version: number
}
```

The class generated for it declares:

```typescript
static __flat: {
  "id": number
  "title": string
  "place"?: never // an object: address its fields
  "place.city"?: string | null
  "ownerId": number
  "owner"?: never // a relation: its fields are in User
  "notes": never
  "version": number
}
static __navProps: {
  "owner"?: typeof User
  "notes": (typeof Note)[]
}
static __pk: number
static __version: "version"
```

In your own code use the helper types of `@atscript/db` instead of the members:

```typescript
import type { NavPropsOf, OwnPropsOf, PrimaryKeyOf } from "@atscript/db";
import type { Task } from "./schema/task.as";

// The paths of the table: "title", "place", "place.city", … but not "owner"
type TaskField = keyof OwnPropsOf<typeof Task>;

// What findById() takes
type TaskId = PrimaryKeyOf<typeof Task>;

// A row of the related table
type TaskNote = InstanceType<NavPropsOf<typeof Task>["notes"][number]>;
```

| Member       | Helper         | Holds                                                                                                                                                                                                                             |
| ------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `__flat`     | `FlatOf`       | Every path with dots and its value type. Objects and relations are `never`, a `@db.json` field is `string`, and an optional path is `<type> \| null`, because a filter may ask for `null`                                              |
| `__ownProps` | `OwnPropsOf`   | The same without the relations                                                                                                                                                                                                    |
| `__navProps` | `NavPropsOf`   | Each relation (`@db.rel.to`, `.from`, `.via`, `.store`) with the class of its table; an array for a to-many relation. An entry is the class: `InstanceType` gives the row type                                                      |
| `__pk`       | `PrimaryKeyOf` | The type of the `@meta.id` field, or an object when the key has several fields. The types of fields with a unique index of their own are added, because `findById()` takes those values too                                       |
| `__version`  | `VersionKeyOf` | The name of the [`@db.column.version`](/api/versioning) field                                                                                                                                                                     |
| `__dim`, `__measure` |      | The names of the fields with [`@db.column.dimension` or `@db.column.measure`](/api/aggregation#dimensions-and-measures-strict-mode)                                                                                              |
| `__write`    | `WriteOf`      | On a [writable view](/views/writable-views#typing): the class of its table, which types the writes. `WriteOf` is exported by [`@atscript/db-client`](/http/client#write-model)                                                     |

- A member is written only when a field has the annotation. Fields from `extends` and annotations from `annotate` blocks count, in any file of the build.
- The fields of a related table are not paths of this table: `owner.name` is not a filter, `$select` or `$sort` path of `Task`. Filter with [`$some` / `$none`](/api/queries#relational-filters) on the relation, or load it with [`$with`](/relations/loading).
- A type that contains itself is listed down to where it repeats. The repeated property is `never`, with nothing below it.

### Types that cannot be listed {#recursive-merges}

A table needs a finite list of paths. When its type runs in a circle through two or more different merges (`A & B`), the compiler refuses the table: `flattening this type reaches mutually recursive merges; split it with named types`.

```atscript
interface Extra {
    note?: string
}

interface Post {
    title: string
    author?: Author & Extra
}

interface Author {
    name: string
    latest?: Post & Extra
}

@db.table 'feeds'
export interface Feed { // refused
    @meta.id
    id: string

    top?: Post
}
```

Give the merges names, `type AuthorX = Author & Extra` and `type PostX = Post & Extra`, and write `author?: AuthorX` and `latest?: PostX`. Or take the merge out of the circle. A merge that leads only back to itself is fine, and relations (`@db.rel.*`) are not followed: the related table is checked as a table of its own.

## Next Steps

- [Storage & Nested Objects](/api/storage) — how nested objects and arrays are stored
- [Defaults & Generated Values](/api/defaults) — auto-generated values and static defaults
- [Indexes & Constraints](/api/indexes) — database indexes, precision, and collation
- [CRUD Operations](/api/crud) — reading and writing data
- [Relations](/relations/) — foreign keys and table relationships
