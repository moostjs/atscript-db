---
outline: deep
---

# Defining Views

<!--@include: ../_experimental-warning.md-->

Views are read-only computed datasets derived from one or more tables. Like tables, they are defined in `.as` files — but instead of full CRUD, views produce read-only query interfaces with joins, filters, and computed columns declared right in your schema.

::: tip A view as its table's read model
A view marked [`@db.view.writable`](./writable-views) is read through and written to its table — one HTTP endpoint answers view rows and takes table writes.
:::

## Marking an Interface as a View

Add `@db.view` to an interface to declare it as a database view:

```atscript
@db.view
export interface ActiveTask {
    // ...
}
```

You can optionally provide a name for the view in the database:

```atscript
@db.view 'active_tasks'
export interface ActiveTask {
    // ...
}
```

If omitted, the interface name is used directly.

::: info
An interface cannot be both `@db.table` and `@db.view` — it's one or the other.
:::

## Entry Table

The `@db.view.for` annotation specifies the primary (entry) table for the view — or another [view](#views-over-views). This is the source that drives the query — all joins are relative to it:

```atscript
@db.view 'active_tasks'
@db.view.for Task
export interface ActiveTask {
    id: Task.id
    title: Task.title
    status: Task.status
}
```

Every managed view requires `@db.view.for`. Without it, the view is treated as [external](./view-types#external-views) — a reference to a pre-existing database view not managed by Atscript.

## Thin Views — `extends` the Entry {#thin-views}

A managed view can `extends` its `@db.view.for` table instead of restating its columns: every field of the table becomes a field of the view, read from the table's own column under the same name. The view declares only what it adds:

```atscript
@db.view 'task_rows'
@db.view.for Task
@db.view.joins Customer, `Customer.id = Task.customerId`, 'left'
export interface TaskRow extends Task {
    customerName?: Customer.name
}
```

A field the view inherits **is** the table's field:

- **It reads the table's own column.** An inherited foreign key (`customerId: Customer.id` on `Task`) reads `tasks.customer_id`, never `customers.id` — even when the view joins `Customer`.
- **It carries the table's annotations and seals** — labels, `@expect.*`, `@db.rel.FK`, `@db.writeOnly`, `@db.encrypted` — and `/meta` serves them.
- **It carries the table's relations.** `$with` loads them and [`$some` / `$none`](/api/queries#relational-filters) filter by them on the view, resolved under the table's name.
- **Its indexes stay the table's.** The view has no index or search index over an inherited field. A field the view declares itself keeps its own index annotations — for a search index on a view, where the engine searches the view.
- Defaults, `@db.onUpdate.*` and the version marker do nothing on reads; a write through a [writable view](./writable-views) goes to the table, which applies them.

An `annotate TaskRow { … }` block, or an `annotate TaskRow as TaskRowForm { … }` copy, may give an inherited field its own annotations (another `@meta.label`); the field stays the table's, and the table keeps its own label.

**The table's interface-level annotations are not inherited.** `extends` brings fields; annotations written on the table itself — `@db.table`, `@db.space`, `@db.schema`, `@db.depth.limit`, `@meta.label` and the rest — belong to the table alone (Atscript's rule for every `extends`). A view over a table in a named space declares the space again, or it is a model of the default space — in the [model manifest](/sync/model-manifest) and in `@TableController`'s space binding:

```atscript
@db.view 'event_rows'
@db.view.for AnalyticsEvent
@db.space 'analytics'
export interface EventRow extends AnalyticsEvent {}
```

Rules (compile time):

- A view extends only its `@db.view.for` entry or plain interfaces. Extending another `@db.table` or `@db.view` is an error — its fields would read a table the view does not read: `A view extends only its @db.view.for entry or plain interfaces — "Customer" brings the fields of "Customer"`. An [external view](./view-types#external-views) extends plain interfaces only.
- The fields of a plain base interface are the view's own fields — the [field rules](#what-a-field-reads) below apply to them.
- An inherited field is not subject to the left-join rule or the scope check.

A [writable view](./writable-views) must extend its table; [host-computed fields](./host-computed) are usually declared on a thin view.

## Joins

Use `@db.view.joins` to bring in columns from other tables. Each join takes a target type, a condition written as a [query expression](/api/queries), and an optional kind:

```atscript
@db.view 'active_tasks'
@db.view.for Task
@db.view.joins Project, `Project.id = Task.projectId`
@db.view.joins User, `User.id = Task.assigneeId`, 'left'
export interface ActiveTask {
    id: Task.id
    title: Task.title
    projectTitle: Project.title
    assigneeName?: User.name   // left join — NULL when the task has no assignee
}
```

The annotation is repeatable. Joins apply in declaration order, on every adapter:

| Kind                | Written as         | Rows without a match                                          |
| ------------------- | ------------------ | ------------------------------------------------------------- |
| `inner` _(default)_ | no third argument  | dropped — like SQL `JOIN`                                     |
| `left`              | `'left'` (3rd arg) | kept, with the joined table's fields `NULL` — SQL `LEFT JOIN` |

Rules for joined fields (checked at compile time):

- **A field read from a left-joined table must be optional** (`assigneeName?: User.name`) — unmatched rows carry `NULL`. `@db.agg.count` and `@db.agg.countDistinct` fields are exempt (they count `0`), and so is a [conditional](./aggregations#conditional-aggregates) `@db.agg.sum` (it is `0` when no row matches); other `sum`/`avg`/`min`/`max` fields over a left-joined table are not.
- **Chained joins.** A join condition may reference the entry table and any join declared **before** it — so you can walk `Order → Customer → Region`:

  ```atscript
  @db.view.for Order
  @db.view.joins Customer, `Customer.id = Order.customerId`
  @db.view.joins Region, `Region.id = Customer.regionId`, 'left'
  ```

  Referencing a join declared later is an error (`… not in scope — a join may reference the entry table and joins declared before it`).

- **Every scope name is unique.** The entry and each join are addressed by their type name. Joining the same table twice, or joining the entry table, is rejected — declare a [join alias](#join-aliases-and-self-joins) to join it under another name.
- **A join target may be a view** — see [Views over views](#views-over-views).

::: tip Editor support
Inside the backticks the VSCode extension completes, hovers and jumps to the fields in scope — the same scope the compiler checks. See [Annotations → Editor support](/adapters/annotations#editor-support) for each argument's scope.
:::

::: warning A filter on a left-joined table makes the join inner
`@db.view.filter` runs after the joins, so a condition on a left-joined table (`` `User.status = 'active'` ``) is false for unmatched rows and drops them — the view behaves as an inner join. Put conditions that should only restrict the _match_ into the join condition instead:
`` `User.id = Task.assigneeId and User.status = 'active'` ``.
:::

### Join Aliases and Self-Joins

A view can join one table twice, or join its own entry table, through a **join alias**: a type alias of the table (or view) annotated with `@db.alias`. The alias is a scope name — inside the view it is addressed like any joined type, and its fields are read through it:

```atscript
@db.alias Employee
export type Manager = Employee

@db.alias Employee
export type Mentor = Employee

@db.view 'staff'
@db.view.for Employee
@db.view.joins Manager, `Manager.id = Employee.managerId`, 'left'
@db.view.joins Mentor, `Mentor.id = Employee.mentorId`, 'left'
@db.view.filter `Manager.city = 'Paris' or Manager.id not exists`
export interface Staff {
    id: Employee.id
    name: Employee.name
    managerName?: Manager.name   // left-joined alias — optional, as for any left join
    mentorName?: Mentor.name
}
```

On SQL adapters the join renders as `LEFT JOIN "employees" AS "Manager"`; on MongoDB the joined documents live under `__joined_Manager` (see [MongoDB → Views](/adapters/mongodb#views)). The physical table is still `employees` — the alias exists only inside view definitions.

Rules (checked at compile time):

- The alias must be declared as `export type X = Target`, where `Target` is the annotation argument and a `@db.table` or `@db.view` (not another alias).
- An alias cannot carry `@db.table` or `@db.view`, is never synced, and cannot be registered on a `DbSpace` (`db.get(Manager)` throws — use `Employee`). At runtime it carries no entity metadata (`isDbEntityType(Manager)` is `false`), and one listed in a `syncSchema` inventory is skipped.
- An alias cannot be the `@db.view.for` entry.
- Each alias is joined at most once per view — declare another alias for another join of the same table.

### First-Row Joins

A join can pick **one representative row**: pass an ordering as the 4th argument and, of the target rows matching the condition, only the first by that ordering joins. Every field read through the join comes from that same row — the classic "oldest open issue of each ticket":

```atscript
@db.alias Issue
export type OldestOpenIssue = Issue

@db.view 'ticket_queue'
@db.view.for Ticket
@db.view.joins OldestOpenIssue, `OldestOpenIssue.ticketId = Ticket.id and OldestOpenIssue.status = 'open'`, 'left', `raisedAt, id`
export interface TicketQueue {
    id: Ticket.id
    title: Ticket.title
    // all from the same row — the oldest open issue (ties → lowest id)
    oldestRaisedAt?: OldestOpenIssue.raisedAt
    oldestIssueId?: OldestOpenIssue.id
    oldestSeverity?: OldestOpenIssue.severity
}
```

- **Ordering.** Comma-separated keys, each a field of the **join target** with an optional `asc` (default) or `desc`: `` `raisedAt` ``, `` `severity desc, raisedAt` ``. A key may be written qualified (`OldestOpenIssue.raisedAt`) — but only with the target. The target's primary key is appended as the final `asc` key unless it already is one, so each adapter picks deterministically.
- **Kind.** The kind must be written to reach the 4th position: `'left'` keeps tickets with no matching issue (fields `NULL`, so they must be optional), `'inner'` drops them.
- **NULL ordering is uniform: NULL is the smallest value** — first in `asc`, last in `desc`, on every adapter. Prefer required order keys.
- **Text order keys follow the column's collation**, which differs between adapters: SQLite and MongoDB compare bytes (`Banana` before `apple`), PostgreSQL uses the database locale (`apple` before `Banana`), and MySQL's default `utf8mb4_0900_ai_ci` ignores case (`Zed` = `zed`, then the primary key decides). Each adapter is deterministic, but the same data can pick a different row on different adapters. When the pick must match across adapters, order by numeric or timestamp keys; the appended primary key breaks ties.
- **Grouped views.** First-row fields work as GROUP BY dimensions; they depend only on the entry row, so they never split a per-entry group. Counts over a regular join of the same table are unaffected. For "first per arbitrary group" use a grouping view as the entry ([views over views](#views-over-views)) and first-row join onto it.
- **Chained joins.** A later join may reference the first-row scope — e.g. the reporter of the oldest issue: ``@db.view.joins Reporter, `Reporter.id = OldestOpenIssue.reporterId`, 'left'``.
- **Typically through an alias** — so the same table can also be joined normally (for counts) in the same view.

Compile-time rules:

| Rule | Check                                                                                                                                         |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| VJ6  | Order keys are scalar fields of the target — no object, array, `@db.json`, `@db.encrypted`, `@db.writeOnly`, `@db.ignore` or navigation field |
| VJ7  | The target (through `@db.alias`) has exactly one `@meta.id` field — composite-key targets are not supported                                   |
| VJ8  | No order key appears twice                                                                                                                    |

An adapter renders a first-row join only when its [`viewCapabilities()`](/adapters/creating-adapters#view-capabilities) include `firstJoin` — every bundled adapter does; otherwise sync refuses the view and the adapter's `ensureTable()` throws. An `@db.encrypted` or `@db.writeOnly` order key is also rejected when the view is first used, not only at compile time: the chosen row would reveal how the sealed values order. How each adapter renders it, and which index serves it, is on the adapter pages ([SQLite](/adapters/sqlite#views), [MySQL](/adapters/mysql#views), [PostgreSQL](/adapters/postgresql#views), [MongoDB](/adapters/mongodb#views)).

To rank or combine values across fields (`openCount * 10 + overdueCount`), add [computed columns](./computed-columns).

## Views over Views

The entry (`@db.view.for`) and the join targets (`@db.view.joins`) may be **views** — managed views, or [external views](./view-types#external-views) that already exist in the database. A view over a view reads the upstream view's **own** columns: a field the upstream renamed with `@db.column`, flattened, extracted from JSON, or computed with `@db.agg.*` is a plain column of the downstream view.

```atscript
@db.view 'city_counts'
@db.view.for Employee
export interface CityCounts {
    city: Employee.address.city

    @db.agg.count
    people: number
}

@db.view 'big_cities'
@db.view.for CityCounts
@db.view.filter `CityCounts.people >= 100`
export interface BigCities {
    city: CityCounts.city
    people: CityCounts.people     // the aggregate, read as a plain column
}

@db.view 'dept_sizes'
@db.view.for Department
@db.view.joins CityCounts, `CityCounts.city = Department.city`, 'left'
export interface DeptSizes {
    id: Department.id
    people?: CityCounts.people
}
```

- A field read from a left-joined view must be optional (the [left-join rule](#joins)); a field that is optional in the upstream view is `null` when missing, like any optional source.
- A chain into an upstream view's `@db.json` field follows the [JSON leaf](#reading-json-leaves) rules; a leaf the upstream view already extracted is read as a plain column.
- A view cannot read itself, directly or through other views (`View 'A' depends on itself: A → B → A`).
- A filter on the downstream view runs after the upstream's `GROUP BY` — the database cannot push it into the aggregation.

Schema sync creates views in dependency order and recreates a view whenever a view it reads is recreated or a table it reads is rebuilt — see [What gets synced → Views that read views](/sync/what-gets-synced#views-that-read-views).

## View Filters

The `@db.view.filter` annotation adds a `WHERE` clause using backtick [query expression](/api/queries) syntax:

```atscript
@db.view.filter `Task.status != 'done'`
```

You can reference any table in scope — both the entry table and all joined tables. View predicates (join conditions, filters, `@db.view.having`) support `=`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`, `exists` / `not exists` and `and` / `or` / `not`; `matches` is rejected at sync on SQL adapters and inside MongoDB join conditions:

```atscript
@db.view.filter `Task.status != 'done' and Task.priority = 'high'`
```

### Simple Views (No Joins)

A view can filter a single table without any joins:

```atscript
@db.view 'active_users'
@db.view.for User
@db.view.filter `User.status = 'active'`
export interface ActiveUser {
    id: User.id
    name: User.name
    email: User.email
}
```

## HAVING Clause

The `@db.view.having` annotation adds a post-aggregation filter (SQL `HAVING` clause). It references the view's **own fields**, unqualified — never source table columns (a qualified `Order.amount` or an unknown field is a compile error):

```atscript
@db.view 'category_stats'
@db.view.for Order
export interface CategoryStats {
    category: Order.category

    @db.agg.sum "amount"
    totalRevenue: number

    @db.agg.count
    orderCount: number
}

@db.view.having `totalRevenue > 1000`
```

The SQL builder resolves view aliases to their aggregate expressions — `totalRevenue` becomes `SUM(orders.amount)` in the generated `HAVING` clause.

::: tip
The `@db.view.having` annotation is only meaningful when aggregation annotations are present. See [Aggregation Views](./aggregation-views) for the full pattern.
:::

## Field Mapping

View fields map to source table columns via chain references. The view field name can differ from the source column name, creating an alias:

```atscript
@db.view.for Task
@db.view.joins User, `User.id = Task.assigneeId`
export interface TaskSummary {
    taskId: Task.id           // aliased — "taskId" maps to Task.id
    title: Task.title         // same name
    assignee: User.name       // aliased — "assignee" maps to User.name

    @db.ignore
    displayLabel?: string     // no column: excluded from CREATE VIEW
}
```

View fields name **logical** paths — `Task.title`, `User.address.city` — and the view reads the **physical** column behind them: a flattened nested field (`address__city`), a `@db.column` rename on the source, or a renamed key on MongoDB. The view's own columns follow the same rules as a table's: a view field with `@db.column` gets that column name, and an object-typed view field over a flattened source object is flattened into one view column per leaf. An object field over a `@db.json` source column needs `@db.json` on the view field too — otherwise sync fails with `source is a JSON column — add @db.json to the view field`. A field can also read a single primitive leaf inside a JSON column — see [Reading JSON leaves](#reading-json-leaves).

### What a field reads {#what-a-field-reads}

The compiler checks which column every field reads:

- **A chain ref reads the entry or a joined type.** `customerName: Customer.name` without `@db.view.joins Customer, …` would read a table that is not in the view's `FROM` clause: `Field "customerName" reads "Customer", which the view does not join — add @db.view.joins Customer, …`. The same view built at run time is refused when it is first used.
- **A field without a chain ref reads the entry's field of the same name** — unless it is an aggregate, a `@db.compute` / `@db.compute.host` field or `@db.ignore`. When the entry has no such field it is an error (`Field "nosuch" reads "Task.nosuch", which does not exist — type it with a chain ref (…) or mark it @db.ignore`); when the primitive types differ it is a warning (`Field "title" is a number, but "Task.title" it reads is a string`).

A view field annotated with `@db.ignore` has no column anywhere — it is excluded from the generated `SELECT` list, from the view's definition hash and from queries, exactly like an ignored table field. A view field, join condition or filter that reads a **source** field with `@db.ignore`, a host-computed field or a navigation relation fails the sync: `… has no column — "x" is @db.ignore, host-computed or a navigation relation`.

A view column over a plain source column — or the `min` / `max` of one — has that column's **storage**, through [views over views](#views-over-views): filters, sorts and calendar buckets on it behave as on the table (a MySQL `TIMESTAMP` column compares and buckets as one). A storage annotation on the view field itself (`@db.mysql.type`, `@db.default.now`) is not consulted. `count`, `sum`, `avg` and `@db.compute` columns hold values of their own: the engine picks their type.

### Write-only and encrypted source fields

A view column inherits the read seals of the source field it reads, so a view never exposes a value differently from its table:

- **Undeclared fields stay out.** A view field that declares part of a nested object (`profile: { city: string }` over a stored `profile` of `city`, `pin` and `note`) returns that part only, on every adapter: in plain reads, `$select: ["profile"]` and through further views. An object that is `null` in the table stays `null`. Type the field `profile: Account.profile` to read the whole object. A `@db.json` value or an array is one value and is read whole.
- **A sealed field inside an array or a `@db.json` value must be declared.** Such a value cannot be read without one of its fields, so a view that takes it and leaves the sealed field out is refused when it is built: `"items" is read whole, with the sealed field "items.key" the view does not declare`. Declare the field (`items: { name: string, key?: string }[]`; it stays sealed, no annotation needed), type the field as the source's (`items: Account.items`), or leave the array out of the view. `@db.agg.min` / `@db.agg.max` over such a value is refused too.
- **`@db.writeOnly`** — a view column over a write-only field, over a leaf of a write-only object, or aggregating one (`@db.agg.max "pin"`) is write-only on the view too. The HTTP view controller seals it out of every read and rejects filters / sorts on it, exactly as on the table.
- **`@db.encrypted`** — a view column over an encrypted field reads the ciphertext column and is encrypted on the view: rows come back **decrypted** (the view needs the `DbSpace` `encryption` config, like the table), and filters / sorts on it are rejected with `ENC_FIELD_FILTER` / `ENC_FIELD_SORT`. An aggregate over an encrypted field fails at first use of the view (`ciphertext cannot be aggregated`) — the table refuses the same aggregate.

A sealed field that an object, array or `@db.json` view field declares again (`profile: { pin: string }`) keeps its seal. The seals travel through [views over views](#views-over-views). No annotation is needed on the view field; `@db.writeOnly` stays an HTTP-layer contract (server code reading the view still sees the value).

The compiler applies the same seals: `@db.column.searchable` / `@db.index.fulltext` on a view field over a write-only source, and `@db.sort.nulls` on one over an encrypted source, are compile errors.

## Reading JSON Leaves

A view field can reference a primitive leaf **inside** a `@db.json` column. The view extracts it into a typed column you can filter, sort and group like any other:

```atscript
@db.table 'users'
export interface User {
    @meta.id
    id: number

    @db.json
    settings?: {
        theme?: string
        fontSize?: number
        beta?: boolean
    }
}

@db.view.for User
export interface UserPrefs {
    id: User.id
    theme?: User.settings.theme
    fontSize?: User.settings.fontSize
    beta?: User.settings.beta
}
```

The leaf must be a `string`, `number` or `boolean` (checked at compile time). The column holds the **declared** type, or `null` when:

| Stored JSON                                  | `theme` (string) | `fontSize` (number) | `beta` (boolean) |
| -------------------------------------------- | ---------------- | ------------------- | ---------------- |
| `{"theme":"dark","fontSize":14,"beta":true}` | `"dark"`         | `14`                | `true`           |
| key missing, or `settings` is `NULL`         | `null`           | `null`              | `null`           |
| JSON `null`                                  | `null`           | `null`              | `null`           |
| another JSON type (`7`, `"14"`, `1`)         | `null`           | `null`              | `null`           |

Values are never coerced — the string `"14"` is not a number, `1` is not `true`. Numbers are read as doubles, so integers beyond 2^53 lose precision.

The same applies to a view field over a whole `@db.json` field of a primitive type (`score?: User.score`, where `score` is `@db.json` and `number`). The view reads its typed value, so it returns `9` rather than the JSON text `'9'`, and it sorts and filters by that value. A view field that declares `@db.json` itself keeps the JSON column as is.

The leaf works everywhere a view column does: in the `SELECT` list, as a `GROUP BY` dimension of an [aggregation view](./aggregation-views), as the source of `@db.agg.*`, and in `@db.view.having`. Join conditions and `@db.view.filter` can't read inside a JSON column — on SQL adapters sync fails with `JSON paths are not supported in view conditions`.

::: warning Not indexed
An extracted column is computed per row when the view is read. Filters and sorts on it scan the source table; no index backs them. When the leaf needs an index, or you want it on the table itself, declare a [derived column](/api/storage#derived-columns) (`@db.column.derived`) on the table — a view can then read that column like any other.
:::

**Per adapter:**

- **SQLite, MySQL / MariaDB, PostgreSQL** — the view guards the type with the database's JSON type function, so the rules above hold even for rows written outside atscript-db. SQLite and MySQL return booleans as `0`/`1`; view reads convert them to `true`/`false`.
- **MongoDB** — the view reads the document path (`settings.theme`) directly, with **no type guard**: a value of another type written outside atscript-db (table writes are validated) comes back as stored.

A path segment containing `"`, `\` or a control character can't be extracted — sync fails with `JSON path segment … can't be extracted`.

## Complete Example

A full view definition with an entry table, two joins, a filter, and field mapping from multiple tables:

```atscript
import { Task } from './task'
import { User } from './user'
import { Project } from './project'

@db.view 'high_priority_tasks'
@db.view.for Task
@db.view.joins User, `User.id = Task.assigneeId`
@db.view.joins Project, `Project.id = Task.projectId`
@db.view.filter `Task.priority = 'high' and Task.status != 'done'`
export interface HighPriorityTask {
    id: Task.id
    title: Task.title
    status: Task.status
    priority: Task.priority
    createdAt: Task.createdAt
    assigneeName?: User.name
    projectTitle: Project.title
}
```

Schema sync translates this into a `CREATE VIEW` statement with the appropriate `SELECT`, `JOIN`, and `WHERE` clauses. See [View Types](./view-types) for how sync manages the view lifecycle, and [Querying Views](./querying-views) for how to read data from views at runtime.

## Next Steps

- [View Types](./view-types) — managed, materialized, and external views
- [Aggregation Annotations](./aggregations) — computing sums, averages, and counts
- [Computed Columns](./computed-columns) — arithmetic over a view's own fields (`@db.compute`)
- [Host-Computed Fields](./host-computed) — view fields the serving host fills (`@db.compute.host`)
- [Writable Views](./writable-views) — a view as its table's read model (`@db.view.writable`)
- [Querying Views](./querying-views) — read-only API for accessing view data
- [Queries & Filters](/api/queries) — query expression syntax used in joins and filters
