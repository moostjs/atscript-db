---
description: "Create, change and drop indexes and foreign keys in schema sync with two helpers that compare for you: you write only the statements of your database."
---

# Indexes and Foreign Keys

Users declare [indexes](/api/indexes) and [foreign keys](/relations/foreign-keys) in the model. In your adapter, one protected method keeps the indexes up to date: `_syncIndexes(dryRun)`. The base class has a helper that compares the indexes and calls you for each change.

## Indexes {#indexes}

This adapter extends the one of [Schema Sync](./sync):

```ts
// src/index-adapter.ts
import { tableIndexName, type TDbIndex } from "@atscript/db";
import { quote } from "./dialect.ts";
import { SyncAdapter } from "./sync-adapter.ts";

export class IndexAdapter extends SyncAdapter {
  protected override _syncIndexes(dryRun: boolean) {
    return this.syncIndexesWithDiff({
      dryRun,
      indexName: (index) => tableIndexName(this.table, index.key),
      listExisting: async () => this.liveIndexes(),
      createIndex: async (index, name) => this.createIndex(index, name),
      dropIndex: async (name) => this.driver.exec(`DROP INDEX ${quote(name)}`),
      renderDesiredColumn: (_index, { name, sort }) => (sort === "desc" ? `${name} DESC` : name),
      skipIndex: ({ type, name }) =>
        type === "plain" || type === "unique" ? undefined : `No ${type} indexes: "${name}"`,
    });
  }
```

```ts
  private createIndex(index: TDbIndex, name: string) {
    const columns = index.fields.map(({ name, sort }) => `${quote(name)} ${sort}`).join(", ");
    const unique = index.type === "unique" ? "UNIQUE " : "";
    this.driver.exec(
      `CREATE ${unique}INDEX ${quote(name)} ON ${quote(this.table)} (${columns})`,
    );
  }

  override async dropIndexesForColumns(columns: string[]) {
    for (const index of this.liveIndexes()) {
      const used = index.columns.some((column) => columns.includes(column.replace(/ DESC$/, "")));
      if (used && index.name.startsWith("atscript__")) {
        this.driver.exec(`DROP INDEX ${quote(index.name)}`);
      }
    }
  }

  private liveIndexes() {
    const pragma = (name: string, of: string) =>
      this.all({ sql: `PRAGMA ${name}(${quote(of)})`, params: [] });
    return pragma("index_list", this.table).map((index) => {
      const name = String(index.name);
      const keys = pragma("index_xinfo", name).filter((part) => part.key === 1);
      return { name, columns: keys.map((k) => (k.desc === 1 ? `${k.name} DESC` : `${k.name}`)) };
    });
  }
}
```

SQLite does not remove a column that an index uses. So `dropIndexesForColumns` drops such an index first.

| Option                              | Meaning                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dryRun`                            | pass it on. If `true`, the helper only lists the changes, for the plan                                                                                                          |
| `listExisting()`                    | the indexes of the database: `{ name, columns, definition? }[]`. Without `columns`, a changed index of the same name is not noticed                                             |
| `createIndex(index, name)`          | `index.fields` has the columns, with `name` and `sort`                                                                                                                          |
| `dropIndex(name)`                   |                                                                                                                                                                                 |
| `indexName(index)`                  | the name in the database. By default `index.key`, which is unique only within a table. If your database wants names that are unique in the whole database, use `tableIndexName` |
| `renderDesiredColumn(index, field)` | a column as `listExisting` reports it. By default the bare name                                                                                                                 |
| `renderDesiredDefinition(index)`    | anything else worth comparing, such as the language of a text index. Compared with `definition`                                                                                 |
| `skipIndex(index)`                  | `undefined`: build it. A text: do not build it, and log this warning. `null`: do not build it, and say nothing. An index that is skipped but exists is dropped                  |
| `renameIndex(from, to)`             | renames an index. Without it, the helper creates the new one and then drops the old one                                                                                         |
| `formerIndexNames(index)`           | names that the index may still have, by default `index.key`                                                                                                                     |
| `isUnmanaged(name)`                 | `true` for an index that you look after yourself                                                                                                                                |
| `prefix`                            | only indexes with this beginning belong to sync, by default `atscript__`. All others are never touched                                                                          |

- **Never write `IF NOT EXISTS`.** The helper creates only what is missing. If the name is taken by something else, the user must see the error.
- **One error does not stop the rest.** The helper goes on with the other indexes and reports all errors at the end. Only a [deadlock or timeout](./errors#retryable) ends it at once, so turn those errors into a `DbError` here too.
- **After a change of the primary key or of a type**, sync may pass a second argument to `_syncIndexes`, with `keepPrimaryKey` and `keepColumns`: indexes to leave alone, because the change was left out with `--safe`. It matters only if your indexes depend on them.

### Other kinds of indexes {#other-kinds}

`index.type` is `"plain"`, `"unique"`, `"fulltext"` or `"geo"`. A text index also has `language`, `match`, and a `weight` for each field. Leave out its fields with `integer: true`: see [Search](./search#numbers).

If you create something outside the helper, such as a table for the text search, report it as well, so that the plan shows it. `createChangeRecorder(dryRun)` does both:

```ts
const { changes, apply } = createChangeRecorder<TIndexChange>(dryRun);
await apply({ name: "search_words", action: "add" }, "create search_words", () => createWords());
```

If an option of your adapter changes how a text index is built, return it from `fulltextEngineConfig(index)`. Then a new value of the option starts a sync.

## Foreign keys {#foreign-keys}

`ensureTable` writes the foreign keys of a new table. For a table that exists, there is a second helper:

```ts
  async syncForeignKeys() {
    return this.compareForeignKeys(false);
  }
  async planForeignKeys() {
    return this.compareForeignKeys(true);
  }
  private compareForeignKeys(dryRun: boolean) {
    const change = `ALTER TABLE ${quote(this.table)}`;
    return this.syncForeignKeysWithDiff({
      dryRun,
      listExisting: () => this.liveForeignKeys(), // Map: name of the constraint → its columns
      dropConstraint: (name) => this.exec(`${change} DROP CONSTRAINT ${quote(name)}`),
      addConstraint: (key) => this.exec(`${change} ADD ${foreignKeySql(quote, key)}`),
    });
  }
```

Without `syncForeignKeys`, sync calls [`recreateTable()`](./sync#recreate-table) for a changed foreign key.

If your database holds the foreign keys (`supportsNativeForeignKeys()` or `enforcesForeignKeyExistence()` is `true`), write one of the two. Without both, sync ends with an error for a table whose foreign keys change.

- **Use the names of the columns.** `key.physicalFields` and `key.physicalTargetFields` are the columns, `key.fields` and `key.targetFields` are the fields of the model. They differ with `@db.column`.
- **`dropForeignKeys(keys)` belongs to it.** The helper compares only the columns of a foreign key. For another target or `onDelete`, sync drops the old one with this method, and `syncForeignKeys` adds it again. Without it, such a change is an error of the table. It also comes before columns change, since a foreign key can block that. Each key is a text: the columns of a foreign key, sorted and joined with a comma, such as `"customerId"`.
- **`onDelete` and `onUpdate`** are in `key`. `foreignKeySql` writes them.
- **Tables that refer to each other** cannot both be created with their foreign keys. `ensureTable` gets `deferForeignKeysTo`, a set of tables: leave out the foreign keys to them. `syncForeignKeys` adds them later.

### Without foreign keys in the database {#app-level}

If `supportsNativeForeignKeys()` and `enforcesForeignKeyExistence()` return `false`, the default, you need nothing of this. The table then [checks the references itself](/relations/foreign-keys), and carries out `onDelete` with your `findMany`, `updateMany` and `deleteMany`.

If your database has foreign keys but cannot carry out every `onDelete` (SQL Server refuses many cascades), create them without an action, keep `supportsNativeForeignKeys()` at `false` and return `true` from `enforcesForeignKeyExistence()`. Throw [`FK_VIOLATION`](./errors#constraints) for the database's refusals, as with native foreign keys. The table then:

- reads no referenced row before a write.
- leaves `restrict` and `noAction` to the database.
- carries out `cascade`, `setNull` and `setDefault` before the delete, in its transaction. `@db.rel.onUpdate` is not carried out: the database refuses to change a key that is in use.
- first counts the rows the database will refuse, through every key with `restrict`, `noAction` or no action. It leaves out a row that another key of the same table to the same parent cascades, and, in a table that refers to itself, the rows being deleted. So a delete that a direct child refuses changes nothing.
- counts a refusing row further down only when the cascade reaches its table. Say a customer's addresses and orders cascade, and an invoice restricts its order: the addresses can be gone when the invoice refuses. The delete's own transaction undoes this. In a caller's transaction, a caller that catches the refusal and commits keeps it.
- deletes a tree in one table (a key to its own table with `cascade`) after the other children of its rows. A delete that picks a row with children and an ancestor of it, but leaves out a row between them, is refused.

## Next steps

- [Views](./views)
- [Keys, Indexes and Foreign Keys](/sync/keys-and-indexes), as the user sees it
- [Search](./search)
