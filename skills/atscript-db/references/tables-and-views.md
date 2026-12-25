# tables-and-views

`db.getTable(T)` / `db.getView(T)` (a table there throws `"T" is a table, not a view — use getTable()`) / `db.get(T)` → cached objects; nothing is created in the database ([schema-sync.md](schema-sync.md) does that). Opening a space → [getting-started.md](getting-started.md).

## Metadata of a table or view (for generic code)

| Member                                                                              |                                                                                                        |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `tableName`, `schema`, `primaryKeys`, `preferredId`, `indexes`                      |                                                                                                        |
| `identifications`, `identificationsVisibleTo(pred)`                                 | the shapes an id may have (key + unique indexes)                                                       |
| `relations`, `relatedTable(name)`, `foreignKeyOf(name)`, `foreignKeys`              |                                                                                                        |
| `flatMap`                                                                           | all fields as dot paths                                                                                |
| `jsonParents`                                                                       | paths stored as one JSON column on SQL (`@db.json`, lists, mixed unions): show or hide them as a whole |
| `getSearchIndexes()`, `isSearchable()`, `isVectorSearchable()`, `isGeoSearchable()` | [search.md](search.md)                                                                                 |
| `getAdapter()`                                                                      | the adapter: transactions, functions of one database                                                   |

Drop by hand: `db.dropTableByName("todos")`, `db.dropViewByName("x")`.

## Storage layout on SQL adapters

| Field                                       | Columns                                                                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| nested object                               | one per leaf, `address__city`; code and filters use `address.city`                                                                                                                                                 |
| `@db.json`, lists, tuples                   | one JSON column. `{}` and `null` stay different; PostgreSQL / MySQL may change the order of properties                                                                                                             |
| `addr?: Address`, `addr: Address \| null`   | as `Address`, every column nullable; all empty reads as `null`                                                                                                                                                     |
| `T \| null`                                 | the column of `T`, nullable                                                                                                                                                                                        |
| `payment: Card \| Bank`                     | columns of all members, shared ones once; a read returns only the fields of the stored member; writing another member empties the old columns. Same name with different types → text; object against scalar → JSON |
| `string \| number`                          | text: **`5` reads back as `"5"`**                                                                                                                                                                                  |
| `Address \| string`, `Address \| Address[]` | one JSON column                                                                                                                                                                                                    |
| type that contains itself                   | refused (`its type contains itself … store it as one value with @db.json`); `Node[]` and `@db.json node?: Node` work. MongoDB / memory store it                                                                    |

- Column or JSON? Columns can be filtered, sorted, indexed and patched per field. JSON can only be read, tested with `$exists` and replaced whole on SQL. One leaf of a JSON object to filter by → `@db.column.derived` ([annotations.md](annotations.md#derived-columns)). Lists to filter by → a table of their own.
- Whole optional object: `{ address: null }`, `$ne: null`, `$exists` = none / some of its fields has a value.
- MongoDB / memory store values as they are, with the same paths.

Column types: `string` `TEXT` (`VARCHAR(n)` with `@expect.maxLength`; **a key or a text with a default is `VARCHAR(255)` on PostgreSQL / MySQL**), `number` double, `number.int` `INTEGER` (PostgreSQL / MySQL, sizes map to their own types), `long` `BIGINT`, `decimal` `NUMERIC(10,2)` by default, `boolean`. SQLite has only `REAL` / `INTEGER` / `TEXT`. Other type: `@db.pg.type`, `@db.mysql.type`.

`decimal` / `long` are TEXT in JS. SQLite keeps 15 digits of a decimal. Never compare two decimals with `===`: `compareExact(a, b)`, `exactKey(v)` from `@atscript/db/meta`.

## Views

```atscript
@db.view 'open_orders'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
@db.view.filter `Order.status != 'shipped'`
export interface OpenOrder {
    @meta.id
    id: Order.id
    total: Order.total
    customerName?: Customer.name
}
```

View, relation or query: filter / sort by a column of another table → view with a join; the other row as an object → `$with`; totals over rows the caller chooses → `aggregate()`; an editable list with joined columns → [writable view](writable-views.md).

| Kind                                                           |                                               |
| -------------------------------------------------------------- | --------------------------------------------- |
| managed: `@db.view.for`                                        | created by sync, calculated at each read      |
| [materialized](#materialized-views): + `@db.view.materialized` | rows stored on PostgreSQL                     |
| external: only `@db.view 'name'`                               | belongs to somebody else; sync only checks it |

### Fields

- `x: Order.total` reads that column; a field WITHOUT a chain ref reads the field of the same name (missing → compile error, other type → warning). Reading a type that is not joined is a compile error.
- **An optional source must be optional in the view**; the compiler only checks it for left joins and calculated fields.
- **A view has a key only with `@meta.id` on its own field or through `extends`.** Without it `findById()` → `null`, `/one/1` → 404, no warning.
- Storage annotations have no effect on view fields, except `@db.column`. A `@db.json` object needs `@db.json` on the view field too.
- One leaf of a JSON object: `theme?: User.settings.theme` (text, number, boolean): filterable and sortable, but calculated per row, no index; another type or missing = `null` (MongoDB returns what is stored). Not in `@db.view.filter` / join conditions on SQL.

### Thin views — `extends` the entry

`export interface OrderRow extends Order { customerName?: Customer.name }` with `@db.view.for Order`: all fields with their annotations, the key and the relations (`$with`, `$some` work on the view); no indexes. Only the table of `@db.view.for` or plain interfaces can be extended. Annotations above the interface do NOT come along: repeat `@db.space`, `@db.schema`. View-only labels → `annotate OrderRow { … }`.

### Joins

- Inner by default: rows without a partner disappear. `'left'` keeps them, joined fields must be optional (counts and conditional sums excepted).
- Conditions may use the table of `@db.view.for` and joins ABOVE. Several matches = several rows.
- A `@db.view.filter` on a left-joined field drops the rows without a partner: put the condition into the join.
- The same table twice / self-join: `@db.alias Employee` + `export type Manager = Employee`, then `Manager.id = Employee.managerId`. Only a name in views: not in `@db.view.for`, no `db.get()`.
- First row only: 4th value of the join, `` 'left', `price desc, id` `` (the kind must be written). Scalar fields of the joined table, its single-field primary key is appended; empty counts as smallest. Text order differs per database: order by numbers or times.
- **Two joined lists multiply each other** and make sums too large: total one of them in a view of its own and join that.
- Views may read views (`for` and joins). A filter on top of totals runs after them.

### Aggregate views

Fields without `@db.agg.*` are the groups. `@db.view.filter` = which rows count, `@db.view.having` = which groups (names of the view; compile error without totals). Annotations and empty groups → [annotations.md § Aggregation](annotations.md#aggregation-view-fields-only). Only totals and no group = one row; on MongoDB no row when nothing matches: `findOne()` may be `null`. The caller chooses the rows (last month)? Use `aggregate()`.

### Computed columns

`` @db.compute `paid + orders * 10` `` → filter, sort and page by it like by any column; also in `@db.view.having`. Empty operand → `null`, `/ 0` → `null`, `7 / 2` = 3.5. Overflow: error of the whole read on PostgreSQL / MySQL, `Infinity` on SQLite / MongoDB. Compare fractions with ranges, not `=`. Hidden from a caller when one of its fields is hidden, write-only when one is; not over encrypted fields. Not on memory.

### Read seals

A view field over a `@db.writeOnly` source is write-only, over an `@db.encrypted` source encrypted (needs the keys; no filter, sort, total), also under another name or in a total. A list / JSON value with a sealed field inside must take the source's type (`items: Account.items`) or declare the field, else refused.

### Reading

Same read methods as a table; every column can be filtered and sorted except JSON, encrypted and host-computed ones. Writes throw (writable views: `view.entryTable`).

**Unused left joins are skipped** (SQLite, MySQL, MongoDB; PostgreSQL does it itself) when the read does not need them and the join finds one row at most (whole primary key, a declared `@db.index.unique`, or a first-row join). So pass `$select`, use `'left'`, declare unique indexes. Such a read uses the model's definition directly on the tables: a user with rights on the view only, or a view changed by hand, needs `viewJoinPruning: false` (adapter option, or `db.getAdapter(View).viewJoinPruning = false`).

### Materialized views

PostgreSQL only: rows are as old as the last `await db.getView(V).refresh()`; neither writes nor sync renew them; reads wait during a refresh. SQLite, MySQL, MongoDB: a normal live view, `refresh()` does nothing. Memory refuses it.

### Read-through on backends without native views

The memory adapter reads the view's table instead. Possible only for: a table as `@db.view.for`, no joins, totals, computed columns, not materialized, same field names, no values from inside JSON, filters of fields against values (no `not (…)` over an optional field, no `null` in a list). Everything else is refused by `getView()` and sync: test on SQLite `:memory:`.

Sync of views → [schema-sync.md](schema-sync.md#views). Actions of the table on a view → [view-actions.md](view-actions.md). Docs: https://db.atscript.dev/views/
