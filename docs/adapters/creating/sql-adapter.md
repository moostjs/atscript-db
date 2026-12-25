---
description: "Write an adapter for an SQL database with the shared builders of @atscript/db-sql-tools: a dialect of a few lines, a complete example for node:sqlite, and which builder belongs to which method."
---

# A SQL Adapter

For an SQL database you do not write the SQL yourself. `@atscript/db-sql-tools` has a builder for each statement. You describe how your database quotes names and passes values, and you run what the builders return.

The example on this page is a complete adapter for `node:sqlite`, the SQLite driver of Node.js. It runs the tables of the [Quick Start](/guide/quick-start).

## 1. The dialect

A `SqlDialect` tells the builders what your database writes in its own way:

```ts
// src/dialect.ts
import { parseRegexString, regexToLike, toSqlValue } from "@atscript/db-sql-tools";
import type { SqlDialect } from "@atscript/db-sql-tools";

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export const dialect: SqlDialect = {
  quoteIdentifier: quote,
  quoteTable: quote,
  toValue: toSqlValue,
  toParam: toSqlValue,
  regex(column, value) {
    const pattern = regexToLike(parseRegexString(value).pattern);
    return { sql: `${column} LIKE ? ESCAPE '\\'`, params: [pattern] };
  },
  unlimitedLimit: "-1",
  createViewPrefix: "CREATE VIEW IF NOT EXISTS",
};
```

These seven members are required. `toSqlValue` turns booleans into `1` and `0`, and objects into JSON. If your driver takes booleans, write your own function. More than 30 other members are optional: see the [reference](./sql-dialect).

If your database has no `LIMIT` or no `true`, read [Other SQL Dialects](./sql-engines).

## 2. Run statements

A builder returns `{ sql, params }`. Two small methods run it, and turn the errors of the driver into [errors of Atscript DB](./errors):

```ts
// src/sql-adapter.ts
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { BaseDbAdapter, constraintViolation } from "@atscript/db";
import type {
  DbQuery,
  FilterExpr,
  TDbFieldMeta,
  TDbUpdateOptions,
  TDbVersion,
  TFieldOps,
  TIndexChange,
} from "@atscript/db";
import * as sql from "@atscript/db-sql-tools";
import type { TSqlFragment } from "@atscript/db-sql-tools";
import { dialect, quote } from "./dialect.ts";

type Row = Record<string, unknown>;

export class SqlAdapter extends BaseDbAdapter {
  protected readonly driver: DatabaseSync;

  constructor(driver: DatabaseSync) {
    super();
    this.driver = driver;
  }

  protected override _transactionOwner() {
    return this.driver;
  }

  protected get table(): string {
    return this.resolveTableName(false);
  }

  protected all({ sql, params }: TSqlFragment): Row[] {
    return this.driver.prepare(sql).all(...(params as SQLInputValue[]));
  }

  protected run({ sql, params }: TSqlFragment) {
    try {
      const { changes, lastInsertRowid } = this.driver
        .prepare(sql)
        .run(...(params as SQLInputValue[]));
      return { count: Number(changes), id: lastInsertRowid };
    } catch (error) {
      const { message } = error as Error;
      const columns = /^UNIQUE constraint failed: (.+)$/.exec(message)?.[1].split(", ");
      if (columns) {
        const names = columns.map((column) => column.slice(column.indexOf(".") + 1));
        throw constraintViolation("CONFLICT", { columns: names }, message);
      }
      if (message.startsWith("FOREIGN KEY")) throw constraintViolation("FK_VIOLATION", {}, message);
      throw error;
    }
  }

  // … the methods of the next three steps
}
```

`resolveTableName(false)` is the name without its [`@db.schema`](/api/tables). If your database has schemas, leave out the argument, and let `quoteTable` quote both parts of `shop.orders`. `_transactionOwner()` says who shares a connection: see [Transactions and Locks](./transactions#owner). If your driver returns promises, make `all` and `run` asynchronous, and `await` them in the methods below.

## 3. Insert and read

```ts
  async insertOne(data: Row) {
    const { id } = this.run(sql.buildInsert(dialect, this.table, data));
    return { insertedId: this._resolveInsertedId(data, id) };
  }

  async insertMany(rows: Row[]) {
    const insertedIds: unknown[] = [];
    for (const row of rows) insertedIds.push((await this.insertOne(row)).insertedId);
    return { insertedCount: rows.length, insertedIds };
  }

  async findMany({ filter, controls }: DbQuery) {
    const where = sql.buildWhere(dialect, filter);
    return this.all(sql.buildSelect(dialect, this.table, where, controls));
  }

  async findOne({ filter, controls }: DbQuery) {
    return (await this.findMany({ filter, controls: { ...controls, $limit: 1 } }))[0] ?? null;
  }

  async count({ filter }: DbQuery) {
    const where = sql.buildWhere(dialect, filter);
    const text = `SELECT COUNT(*) AS n FROM ${quote(this.table)} WHERE ${where.sql}`;
    return Number(this.all({ sql: text, params: where.params })[0].n);
  }
```

## 4. Update, replace, delete

```ts
  protected oneRow(filter: FilterExpr) {
    const where = sql.buildWhere(dialect, filter);
    const keys = this._table.primaryKeys.map((key) => this._table.physicalPath(key));
    if (keys.length === 0 || sql.isExactKeyFilter(filter, keys)) return where;
    const first = { limit: 1, sort: Object.fromEntries(keys.map((key) => [key, 1 as const])) };
    return sql.writeLimitWhere(dialect, quote(this.table), keys.map(quote), where, first);
  }

  // oxlint-disable-next-line max-params
  protected update(
    where: TSqlFragment,
    data: Row,
    ops?: TFieldOps,
    versionColumn?: string,
    expected?: TDbVersion,
  ) {
    const { count } = this.run(
      sql.buildUpdate(
        dialect,
        this.table,
        data,
        where,
        undefined,
        ops,
        versionColumn,
        expected as number | undefined,
      ),
    );
    return { matchedCount: count, modifiedCount: count };
  }

  // oxlint-disable-next-line max-params
  async updateOne(
    filter: FilterExpr,
    data: Row,
    ops?: TFieldOps,
    expected?: TDbVersion,
    opts?: TDbUpdateOptions,
  ) {
    const versionColumn = this._versionColumnFor(opts, expected);
    return this.update(this.oneRow(filter), data, ops, versionColumn, expected);
  }

  async updateMany(filter: FilterExpr, data: Row, ops?: TFieldOps, opts?: TDbUpdateOptions) {
    const where = sql.buildWhere(dialect, filter);
    return this.update(where, data, ops, this._versionColumnFor(opts));
  }

  async replaceOne(filter: FilterExpr, data: Row, expected?: TDbVersion) {
    const { fieldDescriptors, versionColumnPhysical, onUpdateIncPhysical } = this._table;
    const columns = sql.replaceColumnsFor(fieldDescriptors, this.nativeDefaultFns());
    const row = sql.fillReplacePayload(data, columns, versionColumnPhysical, onUpdateIncPhysical);
    const ops = this._onUpdateIncOps();
    return this.update(this.oneRow(filter), row, ops, versionColumnPhysical, expected);
  }

  async replaceMany(filter: FilterExpr, data: Row) {
    const where = sql.buildWhere(dialect, filter);
    return this.update(where, data, this._onUpdateIncOps(), this._table.versionColumnPhysical);
  }

  async deleteOne(filter: FilterExpr) {
    const { count } = this.run(sql.buildDelete(dialect, this.table, this.oneRow(filter)));
    return { deletedCount: count };
  }

  async deleteMany(filter: FilterExpr) {
    const where = sql.buildWhere(dialect, filter);
    return { deletedCount: this.run(sql.buildDelete(dialect, this.table, where)).count };
  }
```

- **`oneRow` keeps `updateOne` to one row.** `isExactKeyFilter` answers whether the filter is the primary key. Without a primary key, the filter is always a unique value. Otherwise `writeLimitWhere` adds a subquery that picks the first row.
- **A replace is an `UPDATE`**, not a delete and an insert: a delete would run `ON DELETE CASCADE`. `fillReplacePayload` adds the columns that the caller left out, as `null`.
- **`buildUpdate` raises the [version](./versions)** and compares it, if you pass the column.

## 5. Create tables

```ts
  override supportsNativeForeignKeys() {
    return true;
  }

  override typeMapper(field: TDbFieldMeta): string {
    if (field.storage === "json" || field.encrypted) return "TEXT";
    if (field.fkTargetField) return this.typeMapper(field.fkTargetField);
    if (field.designType === "boolean") return "INTEGER";
    if (field.designType === "number") return field.isPrimaryKey ? "INTEGER" : "REAL";
    return "TEXT";
  }

  override async tableExists() {
    const text = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?";
    return this.all({ sql: text, params: [this.table] }).length > 0;
  }

  async ensureTable() {
    this.driver.exec(`CREATE TABLE IF NOT EXISTS ${this.tableSql(this.table)}`);
  }

  protected tableSql(name: string): string {
    const { storedDescriptors, primaryKeys, foreignKeys } = this._table;
    const parts = storedDescriptors.map((field) => {
      const { physicalName, designType, optional, defaultValue } = field;
      let column = `${quote(physicalName)} ${this.typeMapper(field)}`;
      if (!optional) column += " NOT NULL";
      if (defaultValue?.kind === "value") {
        column += ` DEFAULT ${sql.defaultValueToSqlLiteral(designType, defaultValue.value)}`;
      }
      return column;
    });
    const keys = primaryKeys.map((key) => quote(this._table.physicalPath(key)));
    if (keys.length > 0) parts.push(`PRIMARY KEY (${keys.join(", ")})`);
    for (const fk of foreignKeys.values()) parts.push(sql.foreignKeySql(quote, fk));
    return `${quote(name)} (${parts.join(", ")})`;
  }

  protected override async _syncIndexes(_dryRun: boolean): Promise<TIndexChange[]> {
    return [];
  }
```

## What is still missing {#missing}

| Model or call                           | What happens now                                               | Page                                                 |
| --------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------- |
| a change of a table                     | sync creates new tables, but does not change them              | [Schema Sync](./sync)                                |
| `@db.index.unique`                      | nothing keeps the values unique                                | [Indexes and Foreign Keys](./sync-indexes)           |
| several rows in one call, nested writes | the rows before an error stay                                  | [Only One Connection](./transactions#one-connection) |
| a view                                  | sync makes an empty table for it, and every read finds nothing | [Views](./views)                                     |

## Which builder for which method {#builders}

| Method                                                 | Builder                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| every one with a `filter`                              | `buildWhere`                                                             |
| `insertOne`                                            | `buildInsert`, or `InsertSqlCache` to reuse the text                     |
| `insertMany`                                           | `chunkInsertRows` and `buildInsertMany`                                  |
| `findOne`, `findMany`                                  | `buildSelect`                                                            |
| [`findManyPerPartition`](./relations#pages-per-parent) | `buildPartitionedSelect`, then `stripPartitionRowNumber`                 |
| `updateOne`, `updateMany`                              | `buildUpdate`                                                            |
| `replaceOne`                                           | `replaceColumnsFor`, `fillReplacePayload`, `buildUpdate`                 |
| `deleteOne`, `deleteMany`                              | `buildDelete`                                                            |
| writes with a [limit](./writes#bounded-writes)         | `writeLimitWhere`, `orderByList`                                         |
| [`aggregate`](./aggregates)                            | `buildAggregateSelect`, `buildAggregateCount`                            |
| [`ensureTable` of a view](./views)                     | `buildCreateView`                                                        |
| [vector and geo search](./search)                      | `buildVectorSearchSelect`, `buildGeoSearchSelect`, and `…Count` for both |

`buildInsertMany` writes one statement for many rows, which is much faster over a network. Rows can have different columns: a missing one becomes `DEFAULT`. `chunkInsertRows` keeps each statement below the number of values that the database accepts. SQLite does not take `DEFAULT` there, which is why the adapter above inserts row by row.

```ts
import { buildInsertMany, chunkInsertRows } from "@atscript/db-sql-tools";

const { columns, batches } = chunkInsertRows(rows, 30_000);
const statements = batches.map((batch) => buildInsertMany(dialect, "orders", batch, columns));
```

## Numbered placeholders {#placeholders}

The builders write `?` for a value. If your driver wants `$1`, set `paramPlaceholder` in the dialect:

```ts
paramPlaceholder: (index) => `$${index}`,
```

Leave it out if you put several fragments together into one statement. Then number the finished statement once, in the driver:

```ts
import { finalizeParams } from "@atscript/db-sql-tools";

const numbered = finalizeParams(
  { paramPlaceholder: (index) => `$${index}` },
  { sql: `SELECT 'a?' AS "q?" WHERE "a" = ? AND "b" IN (?, ?)`, params: [1, 2, 3] },
);
// SELECT 'a?' AS "q?" WHERE "a" = $1 AND "b" IN ($2, $3)
```

A `?` in a text, a comment or a name in double quotes stays as it is. Names in `[…]` or in backticks are not recognized. For a real `?` in SQL, such as an operator of PostgreSQL, write `??`.

## Next steps

- [Schema Sync](./sync): change tables that exist
- [Transactions and Locks](./transactions)
- [`SqlDialect` Reference](./sql-dialect)
