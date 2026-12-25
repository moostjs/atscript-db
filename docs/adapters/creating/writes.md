---
description: "The contract of the writing methods of an adapter: what arrives, which ids and counts to return, what a replace must keep, how to skip conflicts, and writes with a limit."
---

# Writes

This page is the exact contract of `insertOne`, `insertMany`, `updateOne`, `updateMany`, `replaceOne`, `replaceMany`, `deleteOne` and `deleteMany`. The examples extend the [first adapter](./first-adapter).

## What arrives {#data}

The table has checked and prepared the row before you see it:

```ts
await customers.insertOne({ name: "Ada", address: { city: "Rome" }, tags: ["vip"], active: true });

// data that your adapter gets
{ name: "Ada", address__city: "Rome", tags: '["vip"]', active: true, createdAt: 1798164112724 }
```

- **Keys are names of columns**, also in `filter`. A nested object is one column per field, with `__` between the names. If your database stores objects, [turn this off](./values#nested-objects).
- **Lists and `@db.json` fields are JSON text.** One exception: after an [array operator](./patches#without-native-patches), `updateOne` and `updateMany` get a real array.
- **Booleans are booleans, times are numbers** of milliseconds. Convert what your driver does not take, best with [`formatValue`](./values#format-value).
- **Defaults are filled in**, except those that [your database fills](./values#nativedefaultfns). A key with `@db.default.increment` is missing if the caller gave none.
- **An optional field without a value is missing or `null`.** Treat both alike.

Do not change `data` or `filter`. Copy them if you need another form.

## Insert {#insert}

The table calls `insertMany`, also for a single row. `insertOne` is there for code that uses the adapter directly.

Return the ids in the order of the rows. `_resolveInsertedId` builds the id for you:

```ts
return { insertedId: this._resolveInsertedId(data, lastInsertRowid) };
```

| Primary key    | It returns                                                                                                                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| one field      | the value in `data`, or else the second argument                                                                                                                                                           |
| several fields | an object with all parts: `{ orderId: 1, line: 2 }`. A part that the database filled in must be in the third argument, a row such as `RETURNING` gives you. If a part is in neither, the id is `undefined` |
| none           | the second argument                                                                                                                                                                                        |

Several rows must be written completely or not at all. With [transactions](./transactions), the table already opens one around `insertMany`, unless it has only one row.

## Update {#update}

```ts
updateOne(filter, data, ops, expectedVersion, opts);
updateMany(filter, data, ops, opts);
```

- **`data`** has the columns to set. All others stay.
- **`ops`** has the columns to change by a number: `{ inc: { quantity: 2 }, mul: { price: 1.1 } }`. `$dec` arrives as a negative `inc`. A stored `null` counts as 0. Do it in the database, not with a read before.
- **`expectedVersion` and `opts.keepVersion`** belong to [row versions](./versions).
- **`matchedCount` is the number of rows found**, also if nothing changed in them. The table takes 0 for "no such row". Some drivers count only changed rows: switch that off.
- **`updateOne`, `replaceOne` and `deleteOne` write one row at most**, even if more match.

## Replace {#replace}

`replaceOne` writes the row anew: a column that is not in `data` becomes `null`. If you use `UPDATE`, set every column. `fillReplacePayload` of `@atscript/db-sql-tools` does it. Do not delete and insert the row again, because this deletes the rows that refer to it.

`replaceMany` is different: it sets the columns in `data` in all rows found, and [leaves the others](/api/replace#replace-many), like `updateMany`.

### Columns that must stay {#columns-to-keep}

Some columns are never in `data`, but must not become `null`:

| Columns                             | Which fields                                                              | What to do                   |
| ----------------------------------- | ------------------------------------------------------------------------- | ---------------------------- |
| `this._table.insertOnlyPhysical`    | `number.timestamp.created`, [`@db.writable.create`](/api/write-lifecycle) | keep the stored value        |
| `this._table.onUpdateIncPhysical`   | [`@db.onUpdate.inc`](/api/update-stamps#on-update-inc)                    | add 1, also in `replaceMany` |
| `this._table.versionColumnPhysical` | [`@db.column.version`](./versions)                                        | add 1, also in `replaceMany` |
| `opts.keep`                         | fields that the caller [wants to keep](/api/replace#keep-fields)          | keep the stored value        |

```ts
  override supportsReplaceKeep() {
    return true;
  }

  // oxlint-disable-next-line max-params
  override async replaceOne(
    filter: FilterExpr,
    data: Row,
    expected?: TDbVersion,
    opts?: TDbReplaceOptions,
  ) {
    const { insertOnlyPhysical, onUpdateIncPhysical } = this._table;
    const version = this._versionColumnFor();
    const rows = this.match(filter).slice(0, 1);
    if (version && expected !== undefined && rows[0]?.[version] !== expected) rows.pop();
    return this.write(rows, (row) => {
      const next = { ...data };
      for (const c of [...insertOnlyPhysical, ...(opts?.keep ?? [])]) next[c] = row[c];
      for (const c of [...onUpdateIncPhysical, version]) if (c) next[c] = Number(row[c] ?? 0) + 1;
      return next;
    });
  }
```

`opts.keep` arrives only if `supportsReplaceKeep()` returns `true`. Otherwise a call with `keep` is refused with `NOT_SUPPORTED`. If your database stores objects, the names can be paths, such as `"address.zip"`.

In an update, the counters are part of `ops`, and need no work.

SQL adapters use the shared builders: `replaceColumnsFor` leaves out the first group, the last argument of `fillReplacePayload` takes the second and the last, and `this._onUpdateIncOps()` returns the counters as `ops` for `buildUpdate`. The [SQL adapter](./sql-adapter) shows them together.

## Skip rows that exist {#insert-ignore}

`insertMany(rows, { onConflict: "ignore" })` [skips rows](/api/upsert) whose key or unique value is taken. Without your help it throws `ON_CONFLICT_NOT_SUPPORTED`. To support it, return one entry per row, in order: the id, or `null` for a skipped row.

```ts
  override supportsInsertIgnore() {
    return true;
  }

  override async insertManyIgnore(rows: Row[]) {
    const slots: TDbInsertIgnoreSlot[] = [];
    for (const row of rows) {
      try {
        slots.push(await this.insertOne(row));
      } catch (error) {
        if (!isConflict(error)) throw error;
        slots.push(null);
      }
    }
    return slots;
  }
```

- **Skip only taken keys and unique values.** A missing required value or a wrong foreign key must still throw. So do not use `INSERT IGNORE` or `INSERT OR IGNORE`, which hide these errors too. `ON CONFLICT DO NOTHING` is right.
- **A skipped row must not end the transaction.** On PostgreSQL, for example, any failed statement does. Then catching the error, as above, is not possible.
- Rows that collide with each other in the same call are removed before.

The second argument has two hints, for databases with row locks:

| Option                | Meaning                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `inCallerTransaction` | more statements follow in this transaction. Avoid locks that a failed insert leaves behind           |
| `lockConflicts`       | lock the stored rows that collide until the transaction ends. Comes only together with the first one |

## Writes with a limit {#bounded-writes}

[`updateMany` and `deleteMany` with `limit`](/api/bounded-writes) work without any code: the table reads the keys of the first rows, and then writes these rows. If your database can do it in one statement, return `true` from `supportsWriteLimit()`. Then `opts.limit` arrives:

```ts
// { limit: 1000, sort: { changedAt: 1, id: 1 } }
async deleteMany(filter: FilterExpr, opts?: TDbDeleteManyOptions) {
  let where = buildWhere(dialect, filter);
  if (opts?.limit) where = writeLimitWhere(dialect, table, keyColumns, where, opts.limit);
  // …
}
```

- Write the first `limit` rows in the order of `sort`. The primary key is always the last part of it. `nulls` says where empty values go, as in [filters and sorting](./filters#nulls-placement).
- If your statement wrote nothing, the table looks whether rows still match, and tries again up to three times. Return `true` from `writeLimitIsAtomic()` if this cannot happen, because your statement passes over rows that others took.

## Delete {#delete}

Return `{ deletedCount }`. If a foreign key forbids the delete, throw [`FK_VIOLATION`](./errors#constraints).

[Delete rules](/relations/referential-actions) such as `cascade` are carried out by the table, with a read and a write per related table. If your database does this itself, return `true` from `supportsNativeForeignKeys()`: then the table neither cascades nor checks foreign keys before a write. If it checks the foreign keys but leaves the actions to the table, return `true` from `enforcesForeignKeyExistence()` instead: see [Without foreign keys in the database](./sync-indexes#app-level).

## Next steps

- [Row Versions](./versions)
- [Patches](./patches): nested objects and lists in updates
- [Errors](./errors)
