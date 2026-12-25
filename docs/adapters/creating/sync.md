---
description: "The methods that let schema sync read the tables of your database and change them: columns, new tables, primary keys, table options, and what is dropped."
---

# Schema Sync

[Schema sync](/sync/) compares the models with the database and makes the difference. It asks your adapter what is there, and then calls one method per change. With only `ensureTable`, it creates new tables and nothing else. All other methods here are optional.

## Three levels {#levels}

| You write                    | Sync can                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `ensureTable`, `tableExists` | create missing tables. Enough for a database without columns                                        |
| … and `syncColumns`          | also add and rename columns. It compares with the model of the **last sync**, not with the database |
| … and `getExistingColumns`   | compare with the database itself, and so also see what somebody changed by hand                     |

Without `tableExists` or `getExistingColumns`, a plan says `create` for every table, every time.

## Columns {#columns}

Three methods are enough for most changes. This adapter extends the [SQL adapter](./sql-adapter):

```ts
// src/sync-adapter.ts
import type { TColumnDiff, TDbFieldMeta, TExistingColumn } from "@atscript/db";
import * as sql from "@atscript/db-sql-tools";
import { quote } from "./dialect.ts";
import { SqlAdapter } from "./sql-adapter.ts";

export class SyncAdapter extends SqlAdapter {
  override async getExistingColumns(): Promise<TExistingColumn[]> {
    const info = this.all({ sql: `PRAGMA table_info(${quote(this.table)})`, params: [] });
    return info.map(({ name, type, notnull, pk, dflt_value }) => {
      const field = this._table.fieldDescriptors.find((f) => f.physicalName === name);
      let value = dflt_value === null ? undefined : String(dflt_value);
      if (value !== undefined) value = sql.unquoteSqlStringLiteral(value) ?? value;
      if (value !== undefined && field && sql.isFillValue(field, value)) value = undefined;
      return {
        name: String(name),
        type: String(type),
        notnull: notnull === 1,
        pk: Number(pk) > 0,
        dflt_value: value,
      };
    });
  }
```

```ts
  override async syncColumns({ added, renamed }: TColumnDiff) {
    const change = `ALTER TABLE ${quote(this.table)}`;
    for (const { field, oldName } of renamed) {
      this.driver.exec(`${change} RENAME COLUMN ${quote(oldName)} TO ${quote(field.physicalName)}`);
    }
    for (const field of added) {
      this.driver.exec(`${change} ADD COLUMN ${this.newColumn(field)}`);
    }
    return {
      added: added.map((field) => field.physicalName),
      renamed: renamed.map(({ field }) => field.physicalName),
    };
  }

  private newColumn(field: TDbFieldMeta): string {
    const { optional, defaultValue } = field;
    let column = `${quote(field.physicalName)} ${this.typeMapper(field)}`;
    if (!optional) column += " NOT NULL";
    if (!optional || defaultValue?.kind === "value") column += ` DEFAULT ${this.fillSql(field)}`;
    return column;
  }

  private fillSql(field: TDbFieldMeta): string {
    const { designType, defaultValue } = field;
    if (defaultValue?.kind !== "value") return sql.emptyValueLiteral(field);
    return sql.defaultValueToSqlLiteral(designType, defaultValue.value);
  }

  override async dropColumns(columns: string[]) {
    for (const column of columns) {
      this.driver.exec(`ALTER TABLE ${quote(this.table)} DROP COLUMN ${quote(column)}`);
    }
  }
}
```

A model lost `note` and got `gift: boolean` and `code?: string`. The plan of the sync:

```
~ orders — alter
    + gift (boolean) — add
    + code (string) — add
    - note — drop
```

- **`type` must be the same text that `typeMapper` returns**, or the column changes with every sync. Many databases report another spelling, so convert it.
- **A new required column needs a value for the rows that exist.** `emptyValueLiteral(field)` gives `''`, `0`, `'[]'` or `'{}'`. It is not a default of the model, so hide it from `getExistingColumns`, as `isFillValue` does here.
- **If the new field has a generated default**, `defaultValue.kind` is `"fn"`. Then give the rows that exist a value too: the time for `now`, and a different id for each row for `uuid`.
- **Rename before you add.** Both can come in one call.
- **Leave the rest of the argument alone.** It also lists `removed`, `derivedChanged` and `primaryKeyChanged`. They have calls of their own, or were left out with `--safe`: a column that you drop here is lost.
- **For a table that is missing**, `getExistingColumns` returns an empty list.
- **`dflt_value`** is the default as plain text, without quotes. If your database reports a default in another way than you wrote it, `reportedDefault(desired, field)` returns the form to expect.
- **`collation`** is the live collation of a text column, if your database has one. `columnCollation(field)` returns the one that a field with [`@db.column.collate`](/api/collation) should have, in the same spelling. If one of the two is missing, sync does not see a changed collation.
- **`generated: true`** marks a generated column. A [derived column](./views#derived-columns) comes back like this.
- `getExistingColumnsForTable(name)` does the same for another name. Sync needs it to plan a renamed table.

## Other changes of a column {#modify}

| Change                                                                | You need                                                                                                                                                                        | Without it                                                                 |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| another type                                                          | `supportsColumnModify = true`, a property. Then `syncColumns` gets `typeChanged` too                                                                                            | an error, unless the model has [`@db.sync.method`](/sync/change-types)     |
| optional or required, another default or collation                    | the same, with `nullableChanged`, `defaultChanged` and `collationChanged`                                                                                                       | `recreateTable()` is called. Without this one too, the table gets an error |
| an index that blocks the removal of a column                          | `dropIndexesForColumns(columns)`. It is called before `dropColumns`                                                                                                             | the removal fails if your database refuses it                              |
| a `@db.json` object gets one column per field                         | `copyFromJsonColumn(source, targets)`. `buildJsonColumnCopy(dialect, table, source, targets)` writes the SQL, with [three members](./sql-dialect#json-and-views) of the dialect | the table is refused                                                       |
| a text becomes a union with a text in it, such as `Address \| string` | `jsonifyTextColumn(column)`, which makes JSON of the texts. `buildJsonifyText(dialect, table, column)` writes the SQL                                                           | the table is refused                                                       |

### Build the table again {#recreate-table}

If your database cannot change a column in place, `recreateTable()` makes a new table and moves the rows. SQLite needs this method, so add it to the `SyncAdapter`:

```ts
  override async recreateTable() {
    const old = new Set((await this.getExistingColumns()).map(({ name }) => name));
    const fields = this._table.storedDescriptors.filter((field) => old.has(field.physicalName));
    const names = fields.map((field) => quote(field.physicalName));
    const values = fields.map((field, i) => {
      if (field.optional || field.isPrimaryKey) return names[i];
      return `COALESCE(${names[i]}, ${this.fillSql(field)})`; // it may have become required
    });
    const temp = `${this.table}__new`;
    this.driver.exec("PRAGMA foreign_keys = OFF");
    try {
      await this.withTransaction(async () => {
        this.driver.exec(`CREATE TABLE ${this.tableSql(temp)}`);
        this.driver.exec(
          `INSERT INTO ${quote(temp)} (${names.join(", ")}) ` +
            `SELECT ${values.join(", ")} FROM ${quote(this.table)}`,
        );
        this.driver.exec(`DROP TABLE ${quote(this.table)}`);
        this.driver.exec(`ALTER TABLE ${quote(temp)} RENAME TO ${quote(this.table)}`);
      });
    } finally {
      this.driver.exec("PRAGMA foreign_keys = ON");
    }
  }
```

::: danger Switch foreign keys off first
On SQLite, `DROP TABLE` deletes the rows one by one. With `ON DELETE CASCADE`, the rows of **other tables** that refer to them are deleted too. The `PRAGMA` has no effect inside a transaction, so it stands before it. It holds for the whole connection, so sync before your app answers requests.
:::

A value that does not fit the new type must be an error, and not become `0` or `NULL`. SQLite keeps it as it is, so check it before you copy. Renamed columns have their new name already.

Indexes and triggers that somebody added by hand go away with the old table. Create them again. Those of the model come back by themselves.

Do this in one [transaction](./transactions). If your database ends the transaction with every `CREATE` or `DROP`, clean up the new table after an error. But once the old one is gone, **keep it**: it has the only copy of the rows. Put its name into the error.

## Tables {#tables}

| Method                                     | Called for                                          | Rules                                                                                                                    |
| ------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ensureTable({ deferForeignKeysTo })`      | a new table or [view](./views)                      | leave out foreign keys to the tables in this set. They come later, with [`syncForeignKeys`](./sync-indexes#foreign-keys) |
| `renameTable(oldName)`                     | [`@db.table.renamed`](/sync/rename#table)           | do nothing if the old table is gone and the new one is there                                                             |
| `dropTable()`                              | [`@db.sync.method 'drop'`](/sync/change-types#drop) | deletes the rows                                                                                                         |
| `dropTableByName(name, schema?)`           | a table that is no longer in the models             | a missing table is no error. Without this method, every removed table is an error of the sync                            |
| `dropTablesByName(names, schemas?)`        | tables that refer to each other                     | drops one after the other by default                                                                                     |
| `getObjectKind(name, schema?)`             | before a table or view is created                   | `"table"`, `"view"`, `"materialized"` or `undefined`. Then sync refuses to create a table over a view                    |
| `getReferencingForeignKeys(name, schema?)` | before a table is dropped or its key changes        | all foreign keys in the database that point to it: `{ table, fields, targetFields }[]`                                   |
| `afterSyncTable()`                         | at the end, for each table                          | for example to set the counter of the ids                                                                                |

::: danger Never use `CASCADE`
If something else depends on a table that you drop, let the database refuse it. Sync reports the error and tries again next time. With `CASCADE`, data that is in no model disappears.
:::

Methods with a name as an argument run on an adapter **without a table**: do not use `this._table` in them.

## Another primary key {#primary-key}

Sync changes the [key of a table with rows](/sync/keys-and-indexes#primary-key) only if it knows that the new key fits:

| Method                               | Returns or does                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hasRows(name?)`                     | whether the table has a row. The default counts all rows, and knows only its own table. Write a query with `LIMIT 1` that takes a name                        |
| `countKeyViolations(columns, name?)` | the number of rows with an empty or a double key. `buildKeyViolationCount(dialect, quotedTable, columns)` writes the query. Without it, the change is refused |
| `rebuildPrimaryKey({ from, to })`    | replaces the key, in one statement if possible. Without it, `recreateTable()` is called                                                                       |

`name` is the old name of a table that is about to be renamed.

## Options of a table {#table-options}

Options such as a storage engine come from [your own annotations](./values#own-annotations). Two methods list them, and sync compares:

```ts
  getDesiredTableOptions() {
    return [{ key: "engine", value: this.engine ?? "row" }]; // from the model
  }
  async getExistingTableOptions(name = this.table) {
    return [{ key: "engine", value: await this.readEngine(name) }]; // from the database
  }
```

| Method                           | Meaning                                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `applyTableOptions(changes)`     | makes the change: `{ key, oldValue, newValue }[]`                                                                                 |
| `destructiveOptionKeys(changes)` | the keys that need a new table. Sync refuses such a change while the table has rows, unless the model has `@db.sync.method`       |
| `rowLosingOptions(changes)`      | a `Map` from a key to a sentence, for a change after which the database deletes rows. Sync warns, and leaves it out with `--safe` |

## Rare cases {#rare}

- **`syncRefusals(changes)`** returns a promise of texts with the reasons why a change is impossible. Sync reports them and leaves the table alone.
- **`isTableDrifted(safe)`** is asked in every run, also if no model changed. Return a promise of `true` if the table must be looked at anyway. You need it only if your database creates a missing table by itself with the first write.

## Test it

- After each kind of change, sync twice. The second run must have nothing to do.
- Start two processes at the same moment. One syncs, and the other waits. This needs a [`CONFLICT`](./errors#constraints) for a duplicate key.

## Next steps

- [Indexes and Foreign Keys](./sync-indexes)
- [What Sync Changes](/sync/what-gets-synced), as the user sees it
- [Views](./views)
