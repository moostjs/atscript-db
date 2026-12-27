# creating-adapters (an adapter for another database or service)

Only for authors of adapters. Extend `BaseDbAdapter` from `@atscript/db`; for SQL use the builders of `@atscript/db-sql-tools`; never import another adapter package. Complete examples: https://db.atscript.dev/adapters/creating/first-adapter (rows in memory), https://db.atscript.dev/adapters/creating/sql-adapter (SQL). All members with defaults: https://db.atscript.dev/adapters/creating/capabilities

The table checks rows, fills defaults, translates names, encrypts, loads related rows and refuses what the adapter does not declare. The adapter gets small, checked orders with the names of the COLUMNS.

**These fail WITHOUT an error when left out: row versions, columns a replace must keep, transactions, views, `ops`.**

## Required

`insertOne`, `insertMany`, `findOne`, `findMany`, `count`, `updateOne`, `updateMany`, `replaceOne`, `replaceMany`, `deleteOne`, `deleteMany`, `ensureTable`, and the protected `_syncIndexes(dryRun, opts?)` (not abstract, but the first sync fails without it). Export `createAdapter(connection, options?)` → `DbSpace` with `onClose` (needed by `asc db sync`).

| #   | Rule                                                                                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `data` / `filter`: names of columns; nested objects as `address__city` (unless `supportsNestedObjects()`); lists and `@db.json` as JSON text, but a real array after a list operator. Do not change them.                                                                                               |
| 2   | `filter` may be `undefined` = all rows. Obey `$select`, `$sort`, `$skip`, `$limit`.                                                                                                                                                                                                                     |
| 3   | Insert returns ids in the order of the rows: `this._resolveInsertedId(data, generatedId, returnedRow?)`.                                                                                                                                                                                                |
| 4   | `updateOne(filter, data, ops?, expectedVersion?, opts?)`: `ops = { inc, mul }` in the database, a stored `null` counts as 0. `data` may be empty (a touch).                                                                                                                                             |
| 5   | `matchedCount` = rows FOUND, also when nothing changed. `updateOne`, `replaceOne`, `deleteOne` write one row at most.                                                                                                                                                                                   |
| 6   | `replaceOne`: a column missing in `data` becomes `null`, as an `UPDATE`, never delete + insert (cascades!). Keep `this._table.insertOnlyPhysical`, add 1 to `onUpdateIncPhysical` and the version, keep `opts.keep` (only with `supportsReplaceKeep()`). `replaceMany` sets only the columns in `data`. |
| 7   | An operator you do not know must THROW. `$in: []` / `$or: []` find nothing, `$nin: []` / `$and: []` everything.                                                                                                                                                                                         |
| 8   | `$exists` = holds a value, on JSON columns too; `$eq: null` = `null` or missing.                                                                                                                                                                                                                        |

## Row versions

`this._table.versionColumnPhysical` (never `versionColumn`, the name in the model): insert stores 0; every update and replace adds 1 in the SAME statement; with `expectedVersion` write only if equal, else `matchedCount: 0`; with `opts.keepVersion` do not add. `this._versionColumnFor(opts, expectedVersion)` returns the column to raise; `buildUpdate(…, versionColumn, expectedVersion)` does it all. A store with its own tokens (`ETag`): `supportsVersionTokens()`, `expectedVersion` is a text, return the token with every row.

## Capabilities (default: refused with a clear error)

| Member                                                                                                                                                                                                                                                                                                                                                                                    | Allows                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportsInsertIgnore()` + `insertManyIgnore(rows, opts?)`                                                                                                                                                                                                                                                                                                                                | `onConflict: "ignore"`: per row an id or `null`. Skip only key / unique collisions (no `INSERT IGNORE`); must not end the transaction                                                   |
| `supportsNativePatch()` + `nativePatch(…)` (`nativePatchMany?`, `nativePatchBatch?`)                                                                                                                                                                                                                                                                                                      | patches of documents, only with `supportsNestedObjects()`; same results as without                                                                                                      |
| `supportsWriteLimit()`, `writeLimitIsAtomic()`                                                                                                                                                                                                                                                                                                                                            | `limit` in one statement (else keys are read first)                                                                                                                                     |
| `supportsRelationFilters("read" \| "write")`                                                                                                                                                                                                                                                                                                                                              | `$some` / `$none`; own visitors need `relation(field, op, operand)`; a `null` key relates to nothing                                                                                    |
| `findManyPerPartition(query, cols)`                                                                                                                                                                                                                                                                                                                                                       | paging per parent in the database (`buildPartitionedSelect`)                                                                                                                            |
| `supportsWithInRead()`                                                                                                                                                                                                                                                                                                                                                                    | related rows in the same answer: `query.controls.$with`. **Apply every filter and `$select` in it or refuse the read: they may be access rules**                                        |
| `supportsNativeRelations()` + `loadRelations(…)`                                                                                                                                                                                                                                                                                                                                          | own loader; works with names of the MODEL, unchecked: read through `tableResolver(relation.targetType())`                                                                               |
| `canFilterField`, `canSortField`, `filterOps(field)`, `supportsNullsPlacement()`; `emptyValues = "unknown"` (SQL: `$ne` / `$nin` / `$not` skip empty values) or `"unknown-last"` (and sorted last, PostgreSQL), read by offline copies; `comparesTextExactly = false` when text ignores case by default, `declaresExactText(field)` for a collation annotation of your own (owner fields) | filters and order                                                                                                                                                                       |
| `supportsReadLocks()`, `isolationLevels()`                                                                                                                                                                                                                                                                                                                                                | `lock`, `isolation`                                                                                                                                                                     |
| `aggregate(query)`, `aggregateFns()`, `supportsAggregateExpressions()`, `supportsConditionalAggregates()`, `supportsDistinctFieldLists()`, `supportsNestedAggregates()`, `supportsAggregateSearch()` (default `true`: `aggregate()` runs `controls.$search`), `calendarBucketUnits()`                                                                                                     | totals. `null` and missing = one group; empty `$groupBy` = one row; names by `resolveAlias(entry)` (`@atscript/db/agg`); zone unknown → `bucketTimeZoneUnavailable(message)`, never UTC |
| `getSearchIndexes()` (vector ones with `type: "vector"`), `search`, `searchWithCount`, `supportsSearchSnippets(name)`                                                                                                                                                                                                                                                                     | text search: `searchTermGroups(text)`, `searchTermIntegerRanges(text, field.prefix)`; order: numbers, rank, key; no rank with `$rank: false`                                            |
| `isVectorSearchable()`, `vectorSearch…` / `isGeoSearchable()`, `geoSearch…`                                                                                                                                                                                                                                                                                                               | `$score` 0–1 on the common scale / `$distance` in metres                                                                                                                                |
| `supportsNativeForeignKeys()`                                                                                                                                                                                                                                                                                                                                                             | the database checks references and cascades (else the table does)                                                                                                                       |
| `enforcesForeignKeyExistence()`                                                                                                                                                                                                                                                                                                                                                           | the database checks references, the table runs `onDelete` (default: `supportsNativeForeignKeys()`)                                                                                      |
| `supportsNativeViews()`                                                                                                                                                                                                                                                                                                                                                                   | **default `true`: return `false` if you create no views, else a view becomes an empty table**                                                                                           |
| `viewCapabilities()`                                                                                                                                                                                                                                                                                                                                                                      | `"compute"`, `"firstJoin"`                                                                                                                                                              |
| `supportsNestedObjects()`, `nativeDefaultFns()`                                                                                                                                                                                                                                                                                                                                           | documents / `now`, `uuid`, `store` filled by the database                                                                                                                               |

What only some calls cannot do: throw a `DbError("NOT_SUPPORTED", [{ path, message }])`, never leave out a part silently.

## Transactions

`_beginTransaction(opts?)`, `_commitTransaction(state)`, `_rollbackTransaction(state)`; `this._getTransactionState()` in every statement. **Override `_transactionOwner()` with the shared driver** (default: the class). An own `withTransaction(fn, opts)` must call `_checkIsolation(opts)`, for nested calls `_checkJoin(…)`, and `_runInTransactionContext(state, fn, isolation)`.

**One connection only** (SQLite): queue transactions and let every other call wait, else a write of another request runs inside the open transaction and is lost with its rollback.

## Errors

Every statement: `catch (error) { throw asDbError(error); }`.

- Duplicate key → `constraintViolation("CONFLICT", { columns?, name?, primaryKey? }, text)`. Sync depends on it for its lock.
- Foreign key → `constraintViolation("FK_VIOLATION", { columns?, name?, restrict?, referencedBy? }, text)`; `restrict: true` for a blocked delete.
- `DEADLOCK`, `LOCK_TIMEOUT`, `SERIALIZATION_FAILURE` (also at `COMMIT`), driver error in `cause`.
- Remote store: `STORE_FAILED`, `STORE_TIMEOUT`, `STORE_THROTTLED` (`params.retryAfter`); general `message` (it reaches HTTP clients), details in `cause`.

## Keys and values

- `typeMapper(field)`: always the same text for the same field; things that depend on the server → `prepareTypeMapper()`. `formatValue(field)` → `{ toStorage, fromStorage }`, used for filters too; in views look at `field.viewSourceField ?? field`. `prepareId(id, fieldType)`: throw if it cannot be a key.
- `long` / `decimal` are text for the user; read them exactly (`getMetadata().longFields`); `exactComparand(kind, text)` for `$having`.
- `this._table`: `storedDescriptors` (columns to write), `columnDescriptors` (+ derived), `primaryKeys` (model names), `metaIdPhysical`, `uniqueKeySets`, `indexes`, `foreignKeys` (`physicalFields`, `physicalTargetFields`), `isView` (never `instanceof`), `type.metadata`. It is `undefined` on the adapter the space uses for its own work (methods with a table name).
- Own annotations: `onBeforeFlatten`, `onFieldScanned`, `onAfterFlatten`, `getAdapterTableName`, `getMetadataOverrides`, `getValidatorPlugins`.

## Schema sync

| You write                                                  | Sync can                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| `ensureTable({ deferForeignKeysTo })`, `tableExists`       | create tables                                                            |
| `syncColumns(diff)`, `dropColumns(columns)`                | add, rename, remove columns                                              |
| `getExistingColumns()`, `getExistingColumnsForTable(name)` | compare with the database itself                                         |
| `supportsColumnModify = true`                              | change type, nullable, default, collation in place through `syncColumns` |
| `recreateTable()`                                          | the same by rebuilding                                                   |

- **`syncColumns` also gets `removed`, with `--safe` too: never drop there.** Rename before you add. `type` is the same text as from `typeMapper`; a filled value of a new required column (`emptyValueLiteral`) is no default: hide it (`isFillValue`). `collation` per column + `columnCollation(field)`, else changed collations are not seen.
- A changed nullable, default or collation without a way to change columns or rebuild is an **error of the table**: `Nullable, default or collation of "…" in "…" changed but the adapter cannot alter columns or rebuild the table. Migrate manually and re-run.`
- **`recreateTable()`: switch foreign keys off first**, or dropping the old table deletes rows of other tables by cascade; copy `storedDescriptors`; a value that does not fit is an error; once the old table is gone keep the new one and name it in the error.
- Foreign keys: `syncForeignKeys()` (helper `syncForeignKeysWithDiff`), `dropForeignKeys(keys)`. A new or changed key without `syncForeignKeys` and `recreateTable`, and a changed target or `onDelete` without `dropForeignKeys`, is an error of the table.
- Drops: `dropTableByName(name, schema?)`, `dropViewByName(name, schema?)`; a missing object is no error; **never `CASCADE`**. `getObjectKind`, `getReferencingForeignKeys`.
- Key change: `hasRows(name?)`, `countKeyViolations(columns, name?)`, `rebuildPrimaryKey({ from, to })`. A JSON type that is a plain text column: `holdsPlainText(column, tableName)`, else text → JSON is refused for every table with rows.
- Options: `getDesiredTableOptions`, `getExistingTableOptions`, `applyTableOptions`, `destructiveOptionKeys`, `rowLosingOptions`. Impossible changes: `syncRefusals(changes)` (a promise of texts, also for new tables). `isTableDrifted(safe)`: a promise.
- Tables with `@db.table.ownedBy` refuse members of your own (`OWNER_MISSING`). `membersWithoutRows()` returns the names of those that reach no rows, such as a flag; never one that reads or writes.
- Views: `buildCreateView`; `refreshView()`; raise `viewRenderRevision()` when your view SQL changes.
- Test: sync twice, the second run has nothing to do; two processes at once.

```ts
protected override _syncIndexes(dryRun: boolean) {
  return this.syncIndexesWithDiff({
    dryRun,
    listExisting: async () => this.listIndexes(), // { name, columns, definition? }[]
    indexName: (index) => tableIndexName(this._table.tableName, index.key), // names unique per database
    createIndex: async (index, name) => this.run(createIndexSql(index, name)), // never IF NOT EXISTS
    dropIndex: async (name) => this.run(`DROP INDEX "${name}"`),
    skipIndex: (index) => (index.type === "geo" ? "geo indexes are not supported" : undefined), // null: silently
  });
}
```

Only indexes named `atscript__…` belong to sync. Artifacts of your own: `createChangeRecorder(dryRun)`. An option that changes text indexes: `fulltextEngineConfig(index)`.

### Derived columns

Write `field.derived` fields as generated columns (`derivedColumnExpr(dialect, field)`, needs `jsonExtract`), without `NOT NULL` and `DEFAULT`; go through `columnDescriptors`; return `generated: true` for them in `getExistingColumns()`; never insert into them. Nothing to do with `supportsNestedObjects()`.

## SQL helpers (`@atscript/db-sql-tools`)

`SqlDialect` needs `quoteIdentifier`, `quoteTable`, `toValue`, `toParam`, `regex`, `unlimitedLimit`, `createViewPrefix`; more than 30 members are optional: https://db.atscript.dev/adapters/creating/sql-dialect . Then delegate, do not write filters by hand:

| For                        | Builder                                                                                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| every filter               | `buildWhere(dialect, filter, { qualifier? })`: pass the qualifier when your statement gives the table an alias                                                  |
| reads                      | `buildSelect`, `buildPartitionedSelect` + `stripPartitionRowNumber`                                                                                             |
| inserts                    | `buildInsert`, `InsertSqlCache`, `chunkInsertRows(rows, maxParams?, maxRows?)` → `{ columns, batches }`, then `buildInsertMany(dialect, table, batch, columns)` |
| updates, replaces, deletes | `buildUpdate`, `replaceColumnsFor` + `fillReplacePayload`, `buildDelete`; one row: `isExactKeyFilter(filter, keys)` or `writeLimitWhere`                        |
| totals                     | `buildAggregateSelect`, `buildAggregateCount`; dialect `castDouble`, `conditionalAggregate`, `calendarBucket`, …                                                |
| search                     | `searchRankOrder`, `integerSearchArms`, `buildVectorSearchSelect` + `vectorDistanceSource` + `addVectorScore`, `buildGeoSearchSelect` + `renameGeoDistance`     |
| DDL                        | `buildCreateView`, `foreignKeySql`, `defaultValueToSqlLiteral`, `emptyValueLiteral`, `buildKeyViolationCount`, `buildJsonColumnCopy`, `buildJsonifyText`        |

`jsonExtract(column, path, type)`: no parameters, returns `NULL` for another type, never converts. Needed for derived columns and view fields inside JSON.

### Engines without LIMIT, boolean values or row values

All optional; absent = the SQL that SQLite, PostgreSQL and MySQL share. Set only what the engine lacks.

| Member                                             | Set when the engine…                                             | Default → example                                                                                                                               |
| -------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `paging(limit, skip, ordered)` → `{ sql, params }` | has no `LIMIT`, or binds the offset first                        | ` LIMIT ? OFFSET ?` → ` OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`, params `[skip, limit]`; without an order put ` ORDER BY (SELECT NULL)` before it |
| `limitOne`                                         | has no `LIMIT` (in views)                                        | ` LIMIT 1` → ` OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY`                                                                                            |
| `firstRowKey(key, target, condition, orderBy)`     | refuses `ORDER BY` / `LIMIT` in a correlated subquery (in views) | `SELECT key … ORDER BY … LIMIT 1` → `SELECT FIRST_VALUE(key ORDER BY …) FROM target WHERE condition`                                            |
| `emptyOrderBy`                                     | requires an order in `ROW_NUMBER()`                              | none → ` ORDER BY (SELECT NULL)`                                                                                                                |
| `readLockHint(lock)`                               | locks through hints after the table name                         | ` FOR UPDATE` at the end → a hint with a space in front                                                                                         |
| `skipLocked`                                       | writes `SKIP LOCKED` in other words                              | `SKIP LOCKED` → `IGNORE LOCKED`                                                                                                                 |
| `dummyFrom`                                        | needs a `FROM` in every `SELECT`                                 | none → ` FROM DUMMY`                                                                                                                            |
| `booleanLiteral(value)`                            | has no `true` / `false`                                          | `true` → `1`                                                                                                                                    |
| `predicateValue(sql)` + `truthy(column)`           | has no boolean values; set both                                  | `(p)` → `CASE WHEN p THEN 1 ELSE 0 END`; `"c"` → `"c" = 1`                                                                                      |
| `namedDerivedColumns`                              | needs a name for every column of a subquery                      | `false`                                                                                                                                         |
| `aggregateArg(fn, arg, source)`                    | calculates with the stored type                                  | `AVG("price")` → `AVG(CAST("price" AS FLOAT))`                                                                                                  |
| `aggregateResult(fn, expr, source)`                | its driver cannot read the result exactly                        | `SUM(x)` → a cast to text; order and `$having` keep `expr`                                                                                      |
| `orderedWindowFrame`                               | cannot use the default frame for `first` / `last`                | none → ` ROWS UNBOUNDED PRECEDING`                                                                                                              |
| `inList(column, values, negated)`                  | caps parameters per statement                                    | `undefined` below your threshold, else e.g. one JSON parameter                                                                                  |

- `output`, last argument of `buildInsert`, `buildInsertMany`, `InsertSqlCache.build` / `.buildMany`: a clause without parameters between the columns and `VALUES`, for engines that return ids there; written without a space in front.
- `extraColumns`, last argument of `buildSelect` and `buildPartitionedSelect`: more items of the `SELECT` list, without parameters; in the second their names must differ from every column.
- `regexToLike(pattern, { brackets? })` / `tryRegexToLike(…)` / `likeEscape(text, { brackets? })`: patterns for `LIKE ? ESCAPE '\'`, `brackets: true` where `[` has a meaning in `LIKE`. They know `^`, `$`, `.`, `.*` and escapes and **ignore the flags** of a pattern.
- **`$limit: 0`: answer in the adapter with `[]`** if the engine refuses to fetch no rows.
- `buildUpdate` / `buildDelete` with `limit` and `writeLimitWhere` always write `LIMIT`: without it keep `supportsWriteLimit()` `false`, and write one-row updates yourself unless `isExactKeyFilter(…)`.
- Only `regex`, `inList`, `paging` and `geoWithin` return parameters; the rest is text, some of it inside `CREATE VIEW`.
- A dialect with `paramPlaceholder` numbers placeholders itself. When you compose statements from fragments, leave it out and call `finalizeParams({ paramPlaceholder }, fragment)` once in the driver. It skips texts, comments and names in `"…"`, not in `[…]` or backticks: quote with `"`.
- `unlimitedLimit` stays required: `""` with `paging`.
