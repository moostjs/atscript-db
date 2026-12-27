---
description: "Every member of BaseDbAdapter: which you must write, which you can override, the default of each, and what happens if you leave it out."
---

# All Members

`BaseDbAdapter` of `@atscript/db` is the class that your adapter extends. Twelve methods are required. All others are optional: without them, the feature is refused with a clear error, or the table does the work for it. [Some things](../creating-adapters#start-small) fail without an error.

## Required {#required}

| Member                                                                           | Page                                  |
| -------------------------------------------------------------------------------- | ------------------------------------- |
| `insertOne(data)`, `insertMany(rows)`                                            | [Writes](./writes#insert)             |
| `updateOne(filter, data, ops?, expectedVersion?, opts?)`                         | [Writes](./writes#update)             |
| `updateMany(filter, data, ops?, opts?)`                                          | [Writes](./writes#update)             |
| `replaceOne(filter, data, expectedVersion?, opts?)`, `replaceMany(filter, data)` | [Writes](./writes#replace)            |
| `deleteOne(filter)`, `deleteMany(filter, opts?)`                                 | [Writes](./writes#delete)             |
| `findOne(query)`, `findMany(query)`, `count(query)`                              | [Your First Adapter](./first-adapter) |
| `ensureTable(opts?)`                                                             | [Schema Sync](./sync#tables)          |

For schema sync, also write the protected `_syncIndexes(dryRun, opts?)`: see [Indexes](./sync-indexes#indexes). It is not abstract, so TypeScript does not remind you.

## Reads {#reads}

| Member                                            | Default                                                                              | Page                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `findManyWithCount(query)`                        | calls `findMany` and `count`. Override it to do both in one query: `{ data, count }` |                                                       |
| `findManyPerPartition(query, partitionBy)`        | reads all rows and cuts the pages in memory                                          | [Related Rows](./relations#pages-per-parent)          |
| `canFilterField(field)`                           | not JSON, not encrypted                                                              | [Filters](./filters#can-filter-field)                 |
| `canSortField(field)`                             | the same, and no places on the map                                                   | [Filters](./filters#can-filter-field)                 |
| `filterOps(field)`                                | `undefined`: all operators                                                           | [Filters](./filters#filter-ops)                       |
| `supportsNullsPlacement()`                        | `false`: `$nulls` is refused                                                         | [Filters](./filters#nulls-placement)                  |
| `emptyValues`                                     | `undefined`: `$ne` finds empty values, and they are sorted first                     | [Filters](./filters#empty-values)                     |
| `comparesTextExactly`, `declaresExactText(field)` | `true`, and what `@db.column.collate` says                                           | [Filters](./filters#exact-text)                       |
| `supportsRelationFilters(mode)`                   | `false`: `$some` and `$none` are refused                                             | [Related Rows](./relations#supports-relation-filters) |
| `sharesStoreWith(other)`                          | same class and same `_transactionOwner()`                                            | [Related Rows](./relations#same-store)                |
| `supportsWithInRead()`                            | `false`: the table loads relations                                                   | [Related Rows](./relations#with-in-read)              |
| `supportsNativeRelations()`, `loadRelations(…)`   | `false`                                                                              | [Related Rows](./relations#native-relations)          |

## Writes {#writes}

| Member                                                    | Default                                                    | Page                                      |
| --------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- |
| `supportsInsertIgnore()`, `insertManyIgnore(rows, opts?)` | `false`: `onConflict: "ignore"` is refused                 | [Writes](./writes#insert-ignore)          |
| `supportsReplaceKeep()`                                   | `false`: `replaceOne` with `keep` is refused               | [Writes](./writes#columns-to-keep)        |
| `supportsWriteLimit()`                                    | `false`: the table reads the keys first                    | [Writes](./writes#bounded-writes)         |
| `writeLimitIsAtomic()`                                    | `false`: after a write without rows, the table looks again | [Writes](./writes#bounded-writes)         |
| `supportsNativePatch()`, `nativePatch(…)`                 | `false`: the table reads, changes and writes lists         | [Patches](./patches#native-patch)         |
| `nativePatchMany?(…)`, `nativePatchBatch?(items)`         | `nativePatch` for each row                                 | [Patches](./patches#native-patch-many)    |
| `supportsVersionTokens()`                                 | `false`: tables with a token are refused                   | [Row Versions](./versions#version-tokens) |

## Transactions {#transactions}

| Member                                                                                 | Default                      | Page                                                 |
| -------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------- |
| `_transactionOwner()`                                                                  | the class: **override it**   | [Transactions](./transactions#owner)                 |
| `_beginTransaction(opts?)`, `_commitTransaction(state)`, `_rollbackTransaction(state)` | nothing happens              | [Transactions](./transactions#begin-commit-rollback) |
| `withTransaction(fn, opts?)`                                                           | calls the three              | [Transactions](./transactions#own-with-transaction)  |
| `isolationLevels()`                                                                    | none: `isolation` is refused | [Transactions](./transactions#isolation)             |
| `_inherentIsolation()`                                                                 | `undefined`                  | [Transactions](./transactions#isolation)             |
| `supportsReadLocks()`                                                                  | `false`: `lock` is refused   | [Transactions](./transactions#locking-reads)         |

## Types and values {#values}

| Member                                                              | Default                                             | Page                                |
| ------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------- |
| `typeMapper?(field)`, `prepareTypeMapper?()`                        | none                                                | [Values](./values#typemapper)       |
| `formatValue?(field)`                                               | no conversion                                       | [Values](./values#format-value)     |
| `exactComparand?(kind, text)`                                       | the text                                            | [Values](./values#exact)            |
| `supportsNestedObjects()`                                           | `false`: one column per field of an object          | [Values](./values#nested-objects)   |
| `nativeDefaultFns()`                                                | none: the library fills in defaults                 | [Values](./values#nativedefaultfns) |
| `prepareId(id, fieldType)`                                          | returns `id`                                        | [Values](./values#prepare-id)       |
| `onBeforeFlatten?(type)`, `onFieldScanned?(…)`, `onAfterFlatten?()` | none                                                | [Values](./values#own-annotations)  |
| `getAdapterTableName?(type)`, `getMetadataOverrides?(meta)`         | none                                                | [Values](./values#other-methods)    |
| `getValidatorPlugins()`                                             | `[]`                                                | [Values](./values#other-methods)    |
| `registerSpace(space)`, `dispose?()`                                | nothing happens                                     | [Values](./values#other-methods)    |
| `resolveTableName(includeSchema = true)`                            | `schema.table`. Override it if there are no schemas | [Values](./values#table-metadata)   |

## Totals and search {#totals-and-search}

| Member                                                                                                                            | Default                                      | Page                                           |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------- |
| `aggregate(query)`                                                                                                                | `NOT_SUPPORTED`                              | [Aggregates](./aggregates)                     |
| `aggregateFns()`                                                                                                                  | `sum`, `count`, `avg`, `min`, `max`          | [Aggregates](./aggregates#aggregate-functions) |
| `supportsAggregateExpressions()`, `supportsConditionalAggregates()`, `supportsDistinctFieldLists()`, `supportsNestedAggregates()` | `false`                                      | [Aggregates](./aggregates#aggregate-functions) |
| `supportsAggregateSearch()`                                                                                                       | `true`                                       | [Aggregates](./aggregates#aggregate-functions) |
| `calendarBucketUnits()`                                                                                                           | none                                         | [Aggregates](./aggregates#calendar-buckets)    |
| `getSearchIndexes()`                                                                                                              | `[]`                                         | [Search](./search#indexes)                     |
| `isSearchable()`                                                                                                                  | `true` if there is a text index in this list | [Search](./search#indexes)                     |
| `search(…)`, `searchWithCount(…)`                                                                                                 | refused                                      | [Search](./search#text)                        |
| `supportsSearchSnippets(indexName)`                                                                                               | `false`: `$snippet` is refused               | [Search](./search#snippets)                    |
| `isVectorSearchable()`, `vectorSearch(…)`, `vectorSearchWithCount(…)`                                                             | `false`, `NOT_SUPPORTED`                     | [Search](./search#vector)                      |
| `isGeoSearchable()`, `geoSearch(…)`, `geoSearchWithCount(…)`                                                                      | `false`, `GEO_NOT_SUPPORTED`                 | [Search](./search#geo)                         |

## Schema sync {#sync}

All are optional, and sync does without the change or refuses it if they are missing.

| Member                                                                                                                                       | Page                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `tableExists?()`, `getExistingColumns?()`, `syncColumns?(diff)`                                                                              | [Three levels](./sync#levels)                  |
| `getExistingColumnsForTable?(name)`, `dropColumns?(columns)`, `reportedDefault?(desired, field)`, `columnCollation?(field)`                  | [Columns](./sync#columns)                      |
| `supportsColumnModify?`, `dropIndexesForColumns?(columns)`, `copyFromJsonColumn?(…)`, `jsonifyTextColumn?(column)`                           | [Other changes of a column](./sync#modify)     |
| `recreateTable?()`                                                                                                                           | [Build the table again](./sync#recreate-table) |
| `renameTable?(oldName)`, `dropTable?()`, `dropTableByName(name, schema?)`, `dropTablesByName(…)`, `afterSyncTable?()`                        | [Tables](./sync#tables)                        |
| `getObjectKind?(name, schema?)`, `getReferencingForeignKeys?(name, schema?)`                                                                 | [Tables](./sync#tables)                        |
| `hasRows(name?)`, `countKeyViolations?(columns, name?)`, `rebuildPrimaryKey?(change)`                                                        | [Primary key](./sync#primary-key)              |
| `getDesiredTableOptions?()`, `getExistingTableOptions?(name?)`, `applyTableOptions?(…)`, `destructiveOptionKeys?(…)`, `rowLosingOptions?(…)` | [Options](./sync#table-options)                |
| `syncRefusals?(changes)`, `isTableDrifted?(safe)`                                                                                            | [Rare cases](./sync#rare)                      |
| `_syncIndexes(dryRun, opts?)`, `fulltextEngineConfig?(index)`                                                                                | [Indexes](./sync-indexes#indexes)              |
| `syncForeignKeys?()`, `planForeignKeys?()`, `dropForeignKeys?(keys)`                                                                         | [Foreign keys](./sync-indexes#foreign-keys)    |
| `supportsNativeForeignKeys()`, default `false`: the table checks references itself                                                           | [Foreign keys](./sync-indexes#app-level)       |
| `enforcesForeignKeyExistence()`, default `supportsNativeForeignKeys()`: the database checks references, the table runs `onDelete`            | [Foreign keys](./sync-indexes#app-level)       |

`syncIndexes(opts?)` and `planIndexes(opts?)` call `_syncIndexes`. You do not override them.

## Views {#views}

| Member                          | Default                      | Page                                   |
| ------------------------------- | ---------------------------- | -------------------------------------- |
| `supportsNativeViews()`         | `true`                       | [Views](./views#supports-native-views) |
| `viewCapabilities()`            | none: such views are refused | [Views](./views#view-capabilities)     |
| `dropViewByName(name, schema?)` | an error                     | [Views](./views#create)                |
| `refreshView?()`                | none                         | [Views](./views#refresh-view)          |
| `viewRenderRevision()`          | `undefined`                  | [Views](./views#view-render-revision)  |
| `viewJoinPruning`, a property   | `false`                      | [Views](./views#view-join-pruning)     |

## Members of your own {#own-members}

A table [whose rows have an owner](/api/row-owner) refuses every member of the adapter that Atscript DB does not know, with `OWNER_MISSING`: it could read the rows of another owner. If a controller or your own code needs such a member there, name it, but only when it reaches no rows:

```ts
class RemoteAdapter extends BaseDbAdapter {
  allowedWrites = ["insert"];

  override membersWithoutRows() {
    return ["allowedWrites"];
  }
}
```

`getTable(Invoice).dbAdapter.allowedWrites` then works, also before anybody said whose rows are meant. A member that Atscript DB does know stays guarded, even when you name it.

## What you can call {#helpers}

These protected members are ready to use:

| Member                                                                                                                                      | Returns or does                     | Page                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------- |
| `_table`                                                                                                                                    | the table: names, columns, keys     | [Values](./values#table-metadata)                    |
| `_resolveInsertedId(data, generatedId, row?)`                                                                                               | the id to return from an insert     | [Writes](./writes#insert)                            |
| `_versionColumnFor(opts, expectedVersion?)`                                                                                                 | the column to raise, or `undefined` | [Row Versions](./versions#versioned-tables)          |
| `_onUpdateIncOps()`                                                                                                                         | the counters to raise in a replace  | [Writes](./writes#replace)                           |
| `_getTransactionState()`                                                                                                                    | what `_beginTransaction` returned   | [Transactions](./transactions#begin-commit-rollback) |
| `isInTransaction()`, `inTransactionScope()`                                                                                                 | whether a transaction is open       | [Transactions](./transactions#own-with-transaction)  |
| `_checkIsolation(opts)`, `_checkJoin(isolation, join)`, `_runInTransactionContext(state, fn, isolation)`, `_isolationNotSupported(message)` | for your own `withTransaction`      | [Transactions](./transactions#own-with-transaction)  |
| `_indexLogicalPaths(index)`                                                                                                                 | the fields of an index              | [Search](./search#indexes)                           |
| `_resolveGeoColumn(indexName?)`                                                                                                             | the column of a geo index           | [Search](./search#geo)                               |
| `syncIndexesWithDiff(options)`, `syncForeignKeysWithDiff(options)`                                                                          | compare and change                  | [Indexes](./sync-indexes)                            |
| `_log(…)`, `logger`                                                                                                                         | print a statement, or a warning     | [Values](./values#other-methods)                     |
