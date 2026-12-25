---
description: "A complete adapter in one file: tables in a JavaScript Map, with reading, writing, unique keys and schema sync. How to test and publish your own."
---

# Your First Adapter

This adapter keeps its tables in a JavaScript `Map`. It is small, but complete: the tables of the [Quick Start](/guide/quick-start) work on it, with foreign keys, related rows and schema sync. Take it as the skeleton for your own.

It borrows three functions from `@atscript/db-memory`: one filters rows, one sorts them, one picks fields. With a real database, you translate the query instead. If yours speaks SQL, go on with [A SQL Adapter](./sql-adapter) after this page.

## 1. The class

```ts
// src/map-adapter.ts
import { BaseDbAdapter, constraintViolation, DbSpace } from "@atscript/db";
import type { DbQuery, FilterExpr, TFieldOps } from "@atscript/db";
import { buildMemoryPredicate, projectRow, sortRows } from "@atscript/db-memory";

type Row = Record<string, unknown>;
type Tables = Map<string, Row[]>;

export class MapAdapter extends BaseDbAdapter {
  protected readonly tables: Tables;

  constructor(tables: Tables) {
    super();
    this.tables = tables;
  }

  protected get rows(): Row[] {
    const rows = this.tables.get(this._table.tableName);
    if (!rows) throw new Error(`There is no table "${this._table.tableName}"`);
    return rows;
  }

  protected match(filter?: FilterExpr): Row[] {
    return this.rows.filter(buildMemoryPredicate(filter ?? {}));
  }

  // … the methods of the next three steps
}

export function createAdapter(): DbSpace {
  const tables: Tables = new Map();
  return new DbSpace(() => new MapAdapter(tables));
}
```

The function that you give to `DbSpace` is called once per table. So each adapter object has one `this._table`, and all of them share the `Map`, as they would share a connection.

## 2. Tables and reading

```ts
  override supportsNativeViews() {
    return false;
  }

  override async tableExists() {
    return this.tables.has(this._table.tableName);
  }

  async ensureTable() {
    if (!(await this.tableExists())) this.tables.set(this._table.tableName, []);
  }

  protected override async _syncIndexes() {
    return []; // no indexes to create
  }

  async findMany({ filter, controls }: DbQuery) {
    return this.page(this.match(filter), controls);
  }

  protected page(rows: Row[], controls: DbQuery["controls"]) {
    if (controls.$sort) rows = sortRows(rows, controls.$sort);
    const skip = Number(controls.$skip ?? 0);
    const end = skip + Number(controls.$limit ?? Infinity);
    const fields = controls.$select?.asProjection;
    return rows.slice(skip, end).map((row) => ({ ...projectRow(row, fields) }));
  }

  async findOne(query: DbQuery) {
    return (await this.findMany(query))[0] ?? null;
  }

  async count({ filter }: DbQuery) {
    return this.match(filter).length;
  }
```

- **`supportsNativeViews()` says that there are no [views](./views#supports-native-views).** The default is `true`. Then sync would make an empty table for each view, and every read of it would find nothing.
- **`filter` can be `undefined`.** It means all rows, although its type does not say so.
- **`$sort`, `$skip` and `$limit` have the type `unknown`**, so convert them.
- **Obey `$select`.** The table does not remove fields that you return and nobody asked for.
- **Without `_syncIndexes`, the class compiles**, but the first sync fails: `MapAdapter implements neither syncIndexes nor _syncIndexes`.

## 3. Insert

```ts
  async insertOne(data: Row) {
    const row = { ...data };
    const key = this._table.metaIdPhysical;
    if (key) row[key] ??= Math.max(0, ...this.rows.map((r) => Number(r[key]))) + 1;
    this.checkUnique(row);
    this.rows.push(row);
    return { insertedId: this._resolveInsertedId(row, undefined) };
  }

  async insertMany(data: Row[]) {
    const insertedIds: unknown[] = [];
    for (const row of data) insertedIds.push((await this.insertOne(row)).insertedId);
    return { insertedCount: data.length, insertedIds };
  }

  protected checkUnique(row: Row, self?: Row) {
    for (const columns of this._table.uniqueKeySets) {
      const same = (r: Row) => r !== self && columns.every((c) => r[c] != null && r[c] === row[c]);
      if (this.rows.some(same)) throw constraintViolation("CONFLICT", { columns }, "duplicate key");
    }
  }
```

- **The names in `data` are those of the columns**, not of the fields, and defaults are filled in. Only a key with `@db.default.increment` is left to you.
- **A duplicate key must be a `CONFLICT`.** Schema sync relies on it for its lock: see [Errors](./errors).

## 4. Update, replace, delete

```ts
  protected write(rows: Row[], change: (row: Row) => Row) {
    for (const row of rows) {
      const next = change(row);
      this.checkUnique(next, row);
      this.rows[this.rows.indexOf(row)] = next;
    }
    return { matchedCount: rows.length, modifiedCount: rows.length };
  }

  protected patch(rows: Row[], data: Row, ops?: TFieldOps) {
    return this.write(rows, (row) => {
      const next = { ...row, ...data };
      for (const c in ops?.inc) next[c] = Number(next[c] ?? 0) + ops.inc[c];
      for (const c in ops?.mul) next[c] = Number(next[c] ?? 0) * ops.mul[c];
      return next;
    });
  }

  async updateOne(filter: FilterExpr, data: Row, ops?: TFieldOps) {
    return this.patch(this.match(filter).slice(0, 1), data, ops);
  }

  async updateMany(filter: FilterExpr, data: Row, ops?: TFieldOps) {
    return this.patch(this.match(filter), data, ops);
  }

  async replaceOne(filter: FilterExpr, data: Row) {
    return this.write(this.match(filter).slice(0, 1), () => ({ ...data }));
  }

  async replaceMany(filter: FilterExpr, data: Row) {
    return this.patch(this.match(filter), data);
  }

  protected remove(rows: Row[]) {
    const left = this.rows.filter((row) => !rows.includes(row));
    this.tables.set(this._table.tableName, left);
    return { deletedCount: rows.length };
  }

  async deleteOne(filter: FilterExpr) {
    return this.remove(this.match(filter).slice(0, 1));
  }

  async deleteMany(filter: FilterExpr) {
    return this.remove(this.match(filter));
  }
```

`$inc`, `$dec` and `$mul` arrive in `ops`, not in `data`. If you ignore `ops`, such an update does nothing and reports success.

## Run it

```ts
// src/main.ts
import { syncSchema } from "@atscript/db/sync";
import { createAdapter } from "./map-adapter.ts";
import { Customer, Order } from "./shop.as.js";

const db = createAdapter();
console.log((await syncSchema(db, [Customer, Order])).status);
console.log((await syncSchema(db, [Customer, Order])).status);

const customers = db.getTable(Customer);
const orders = db.getTable(Order);

await customers.insertOne({ name: "Ada", email: "ada@example.com" });
await orders.insertMany([
  { product: "Green tea", quantity: 2, customerId: 1 },
  { product: "Teapot", quantity: 1, customerId: 1 },
]);
await orders.updateOne({ id: 1, quantity: { $inc: 3 } });

const [top] = await orders.findMany({ controls: { $sort: { quantity: -1 }, $with: ["customer"] } });
console.log(`${top.customer.name}: ${top.quantity} x ${top.product}`);

await orders
  .insertOne({ id: 2, product: "Cup", quantity: 1, customerId: 1 })
  .catch((error) => console.log(error.code, error.errors[0].path, error.errors[0].message));
await orders
  .insertOne({ product: "Cup", quantity: 1, customerId: 9 })
  .catch((error) => console.log(error.code, error.errors[0].message));
```

```text
[schema-sync] synced: 2 create
synced
up-to-date
Ada: 5 x Green tea
CONFLICT id Value must be unique
FK_VIOLATION References a non-existent record in "customers"
```

You wrote no code for `$with` or for the foreign key. The table loads the customers with a second `findMany`, and checks the key with `count`.

## What is still missing {#missing}

This adapter ignores some things without an error. Add them before you use it for more than a test:

| Model or call                                  | What happens now                            | Page                                     |
| ---------------------------------------------- | ------------------------------------------- | ---------------------------------------- |
| `@db.column.version`                           | no version is stored, `$cas` is not checked | [Row Versions](./versions)               |
| `@db.onUpdate.inc`, `number.timestamp.created` | a replace loses the value                   | [Writes](./writes#columns-to-keep)       |
| several rows in one call, nested writes        | the rows before an error stay               | [Transactions and Locks](./transactions) |

Totals, search and other features answer with an error, until you [add them](./capabilities).

## Test it {#test}

- **Compare with another adapter.** Run the same calls on yours and on [`@atscript/db-memory`](/adapters/memory) or SQLite, and compare the answers. Rows with `null`, booleans, dates, lists and nested objects show most mistakes.
- **Sync twice.** After a sync, `new SchemaSync(db).plan(models, { force: true })` must have the status `in-sync` for every entry. If not, your adapter reads the tables in another way than it writes them.
- **Break every constraint once**, and check the `code` and the `path` of the error.

## Publish it {#publish}

- **Export `createAdapter(connection, options)`**, which returns a `DbSpace`. [`asc db sync`](/sync/configuration) calls it with the two values of the configuration. Without it, the command stops: `Adapter package "…" does not export a createAdapter function.`
- **Close the driver in `onClose`**, because `createAdapter` opened it:

  ```ts
  export function createAdapter(connection: string, options?: MyOptions): DbSpace {
    const driver = new MyDriver(connection, options);
    return new DbSpace(() => new MyAdapter(driver), { onClose: () => driver.close() });
  }
  ```

- **Make `@atscript/db` a peer dependency**, so that your package and the app use the same copy.
- Annotations of your own need a plugin: see [Keys, Types and Values](./values#own-annotations).

To try it before you publish, set `adapter` in the configuration to a file: `"./src/map-adapter.ts"`.

## Next steps

- [A SQL Adapter](./sql-adapter)
- [Writes](./writes): the full contract of the methods above
- [All Members](./capabilities)
