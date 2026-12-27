---
description: "Every member of SqlDialect with its default and an example, and all builders and helpers of @atscript/db-sql-tools for a SQL adapter."
---

# `SqlDialect` Reference

A dialect tells the builders of `@atscript/db-sql-tools` how your database writes SQL. How to use it is in [A SQL Adapter](./sql-adapter), with a second example in [Other SQL Dialects](./sql-engines).

Seven members are required. If you leave out another one, you get the SQL in the column "Default", which SQLite, PostgreSQL and MySQL share.

## Required {#required}

| Member                  | Returns                                                                           | Example                    |
| ----------------------- | --------------------------------------------------------------------------------- | -------------------------- |
| `quoteIdentifier(name)` | the name in quotes. Double the quotes inside                                      | `"order"`                  |
| `quoteTable(name)`      | the same for a table, which can be `schema.table`                                 | `"shop"."orders"`          |
| `toValue(value)`        | a value to write, in a form that the driver takes. `toSqlValue` is ready to use   | `true` becomes `1`         |
| `toParam(value)`        | the same for a value in a filter                                                  |                            |
| `regex(column, value)`  | the condition for `$regex`, as `{ sql, params }`. `value` is a `RegExp` or a text | `"name" ~ ?`               |
| `unlimitedLimit`        | the number for "no limit", used when there is only a `$skip`                      | `"-1"`                     |
| `createViewPrefix`      | the beginning of the statement for a view                                         | `"CREATE OR REPLACE VIEW"` |

`column` and `expr` are always SQL that is quoted already.

## Parameters and literals {#parameters}

| Member                            | Purpose                                                                                                  | Default                   | Example                           |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------- | --------------------------------- |
| `paramPlaceholder(index)`         | the placeholder with its number, from 1. Applied by [`finalizeParams`](./sql-adapter#placeholders)       | `?`                       | `` (i) => `$${i}` ``              |
| `relatedPlaceholder(value)`       | the placeholder for a value that is compared in a [related table](./relations#supports-relation-filters) | `?`                       | `CAST(? AS BIGINT)`               |
| `stringLiteral(value)`            | a text inside SQL, for example in a view. Needed if `\` has a meaning in your texts                      | `'it''s'`                 |                                   |
| `booleanLiteral(value)`           | a boolean inside a view                                                                                  | `true`, `false`           | `1`, `0`                          |
| `inList(column, values, negated)` | a long `$in` or `$nin`, as `{ sql, params }`, or `undefined` for the default                             | `"id" IN (?, ?)`          | [see there](./sql-engines#limits) |
| `insertDefaults(rows)`            | what follows `INSERT INTO "orders"` for rows without any value                                           | `DEFAULT VALUES`, one row | `() VALUES (), ()`                |

## Queries {#queries}

### Pages {#paging}

| Member                                         | Purpose                                                                                                                          | Default                                                           | Example                                                                |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `paging(limit, skip, ordered)`                 | the text after `ORDER BY` with its parameters, as `{ sql, params }`. `ordered` tells whether there is an `ORDER BY`              | `LIMIT ? OFFSET ?`                                                | `OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`                                 |
| `limitOne`                                     | keeps the first row of a subquery in a view                                                                                      | `" LIMIT 1"`                                                      | `" OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY"`                              |
| `firstRowKey(key, target, condition, orderBy)` | the `SELECT` of the key of the first row in a view, if your database refuses `ORDER BY` in a subquery that reads the outer query | `SELECT key FROM target WHERE condition ORDER BY orderBy LIMIT 1` | `SELECT FIRST_VALUE(key ORDER BY orderBy) FROM target WHERE condition` |
| `emptyOrderBy`                                 | the order in `ROW_NUMBER() OVER (…)` when the query has none                                                                     | nothing                                                           | `" ORDER BY (SELECT NULL)"`                                            |

`paging` is called only if there is a limit or a skip. `$limit: 0` reaches it: if your database refuses this, answer such a query [without SQL](./sql-engines#what-goes-wrong). Geo and vector searches and grouped queries use `paging` as well.

### Order, locks and filters {#order}

| Member                                  | Purpose                                                                                                        | Default                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `nullsSortLargest`                      | `true` if your database sorts `NULL` as the largest value, as PostgreSQL does                                  | `false`                                     |
| `nullsPlacementSyntax`                  | `true` if it knows `NULLS FIRST` and `NULLS LAST`                                                              | `false`: `("note" IS NULL) ASC, "note" ASC` |
| `readLockHint(lock)`                    | the text after the table name for a [locking read](./transactions#locking-reads), with a space in front        | `FOR UPDATE` or `FOR SHARE` at the end      |
| `skipLocked`                            | the words after `FOR UPDATE` for a locking read that skips locked rows                                         | `SKIP LOCKED`                               |
| `dummyFrom`                             | the end of a `SELECT` that reads no table, if your database needs a `FROM`, such as `" FROM DUMMY"`            | nothing: `SELECT 1 AS "count"`              |
| `integerText(column)`                   | an integer as text, for `$regex` on a number                                                                   | `CAST("no" AS TEXT)`                        |
| `geoWithin(column, { center, radius })` | the condition for [`$geoWithin`](/search/geo-search#geo-within), as `{ sql, params }`. The radius is in metres | an error, `GEO_NOT_SUPPORTED`               |
| `predicateValue(sql)`                   | a condition as a value, if your database has no booleans. `sql` can contain `?`: keep them in their order      | `("status" = ?)`                            |
| `truthy(column)`                        | the test of such a value                                                                                       | the column alone                            |

An example for the last two: `CASE WHEN "status" = ? THEN 1 ELSE 0 END` and `"c" = 1`. Set both or none.

## Aggregates {#aggregates}

| Member                                 | Purpose                                                                                                                            | Default                                  |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `conditionalAggregate`                 | how to write [`$where`](/api/conditional-aggregates): `"filter"` for `SUM(x) FILTER (WHERE …)`, `"case"` for `SUM(CASE WHEN …)`    | an error, `AGG_WHERE_NOT_SUPPORTED`      |
| `countDistinctColumns(columns, when?)` | `countDistinct` over several columns, without rows with a `NULL`. `when` is a condition, only with `"case"`                        | an error, `AGG_FIELD_LIST_NOT_SUPPORTED` |
| `castDouble(expr)`                     | the value as a floating-point number, for [calculations](/api/aggregate-expressions) and calculated view columns                   | an error                                 |
| `calendarBucket(column, bucket)`       | the label of a [calendar period](./aggregates#calendar-buckets)                                                                    | an error, `BUCKET_NOT_SUPPORTED`         |
| `bucketAliasInHaving`                  | `true` if `HAVING` must use the name of a period instead of its expression, as in MySQL                                            | `false`                                  |
| `booleanAggregates`                    | the functions for `min` and `max` of a boolean, such as `{ min: "BOOL_AND", max: "BOOL_OR" }`                                      | `MIN` and `MAX`                          |
| `anyValue(expr, field)`                | one value of a group, whose values are all equal. Needed if `MIN` does not take every type                                         | `MIN(expr)`                              |
| `aggregateArg(fn, arg, source)`        | the argument of a function, if the database would calculate with the wrong type                                                    | `arg`                                    |
| `aggregateResult(fn, expr, source)`    | the result in the `SELECT`, if the driver cannot read it exactly                                                                   | `expr`                                   |
| `orderedWindowFrame`                   | the frame in the window of `first` and `last`, after its `ORDER BY`                                                                | nothing: that of the database            |
| `namedDerivedColumns`                  | `true` if every column of a subquery needs a name                                                                                  | `false`                                  |
| `mapQueryError(error, arithmetic)`     | turns an error of the driver into a `DbError`, or returns `undefined`. Called only through `mapQueryErrors(dialect, fn, controls)` | the error stays                          |

An example for `aggregateArg` and `aggregateResult`. This database calculates `AVG` of whole numbers as a whole number, and its driver reads decimals as JavaScript numbers:

```ts
  aggregateArg: (fn, arg) => (fn === "avg" ? `CAST(${arg} AS FLOAT)` : arg),
  aggregateResult: (_fn, expr, source) =>
    source.exact ? `CAST(${expr} AS VARCHAR(48))` : expr,
```

```sql
SELECT "status", CAST(SUM("total") AS VARCHAR(48)) AS "t", AVG(CAST("qty" AS FLOAT)) AS "a"
FROM "orders" WHERE 1=1 GROUP BY "status" ORDER BY SUM("total") DESC
```

`source.exact` is `"decimal"`, `"long"` or `undefined`, and `source.field` is the field, except in a view. The order and `$having` use the value without `aggregateResult`, so they compare numbers and not texts. Views do not use `aggregateResult`.

## JSON and views {#json-and-views}

| Member                            | Purpose                                                                                                                                       | Without it                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `jsonExtract(column, path, type)` | one value in a JSON column as `"string"`, `"number"` or `"boolean"`, or `NULL` if it has another type. See [Views](./views#view-capabilities) | views and derived columns that need it are refused |
| `jsonExtractText(column, path)`   | the value as text, `NULL` for a JSON `null`. For [sync](./sync#modify)                                                                        | such a change is refused                           |
| `jsonExtractValue(column, path)`  | the value as JSON                                                                                                                             | the same                                           |
| `jsonFromText(column)`            | a text as JSON: valid JSON stays, any other text becomes a JSON text                                                                          | the same                                           |
| `schemaQualified`                 | `true` if tables have a `@db.schema`. Then views read from `"shop"."orders" AS "orders"`                                                      | the schema is ignored                              |
| `derivedMergeHint(alias)`         | a hint after `SELECT` in a read with [skipped joins](./views#view-join-pruning)                                                               | no hint                                            |

::: warning Text without parameters
Only `regex`, `inList`, `paging` and `geoWithin` can return parameters. All other members return text only, and some of it ends up in `CREATE VIEW`.
:::

## Builders {#builders}

All take the dialect first and return `{ sql, params }`. A `where` is the result of `buildWhere`. `buildWhere`, `writeLimitWhere` and `vectorDistanceSource` are parts of a statement, so they leave the placeholders as `?`. If you write a statement around them, call `finalizeParams` at the end. The others have done it.

| Function                                                                                                  | Statement                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildWhere(dialect, filter, options?)`                                                                   | the condition. `1=1` without a filter. Options: `columnRef`, `qualifier`, `placeholder`                                                         |
| `buildSelect(dialect, table, where, controls?, lock?, defaultOrder?, extraColumns?)`                      | a read                                                                                                                                          |
| `buildPartitionedSelect(dialect, table, where, controls, partitionBy, extraColumns?)`                     | [a page for each parent](./relations#pages-per-parent)                                                                                          |
| `buildInsert(dialect, table, data, output?)`                                                              | one row                                                                                                                                         |
| `buildInsertMany(dialect, table, rows, columns?, output?)`                                                | many rows, with `DEFAULT` for a missing column                                                                                                  |
| `buildUpdate(dialect, table, data, where, limit?, ops?, versionColumn?, expectedVersion?)`                | an update                                                                                                                                       |
| `buildDelete(dialect, table, where, limit?)`                                                              | a delete                                                                                                                                        |
| `writeLimitWhere(dialect, quotedTable, quotedKeys, where, { limit, sort })`                               | a condition for the [first rows only](./writes#bounded-writes)                                                                                  |
| `buildAggregateSelect(dialect, table, where, controls)`, `buildAggregateCount(…)`                         | [totals](./aggregates), and the number of groups                                                                                                |
| `buildGeoSearchSelect(…)`, `buildGeoSearchCount(…)`                                                       | [geo search](./search#geo)                                                                                                                      |
| `vectorDistanceSource(…)`, `buildVectorSearchSelect(…)`, `buildVectorSearchCount(…)`                      | [vector search](./search#vector)                                                                                                                |
| `buildCreateView(dialect, name, plan, columns, resolveField)`                                             | [a view](./views#create). Returns the text only                                                                                                 |
| `buildKeyViolationCount(dialect, quotedTable, columns)`                                                   | rows that [do not fit a new key](./sync#primary-key). Returns the text only                                                                     |
| `buildJsonColumnCopy(dialect, table, source, targets, cast?)`, `buildJsonifyText(dialect, table, column)` | [JSON to columns, and texts to JSON](./sync#modify). They return the text only. `cast(expr, target)` converts a value to the type of its column |

`table` can also be the result of [`viewReadSource`](./views#view-join-pruning). `new InsertSqlCache(dialect)` has `build` and `buildMany`, which keep the text of an insert for the next row with the same columns.

## Helpers {#helpers}

| Function                                                                              | Returns                                                                                                                  |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `finalizeParams(dialect, { sql, params })`                                            | the statement with numbered [placeholders](./sql-adapter#placeholders)                                                   |
| `buildProjection(dialect, select?)`                                                   | the list of columns: `"id", "name"`, or `*`                                                                              |
| `orderByList(dialect, sort, nulls?, prefix?)`                                         | the order: `"total" DESC, "id" ASC`                                                                                      |
| `readLockSql(lock)`                                                                   | `FOR UPDATE NOWAIT`                                                                                                      |
| `stripPartitionRowNumber(rows)`                                                       | the rows without the extra column of `buildPartitionedSelect`                                                            |
| `replaceColumnsFor(…)`, `fillReplacePayload(…)`                                       | the row for a [replace](./writes#columns-to-keep)                                                                        |
| `chunkInsertRows(rows, maxParams?, maxRows?)`                                         | `{ columns, batches }`: groups of rows for [several inserts](./sql-engines#limits). By default at most 60,000 parameters |
| `isExactKeyFilter(filter, keyColumns)`                                                | `true` if the filter names one row by its key                                                                            |
| `toSqlValue(value)`                                                                   | `1` and `0` for booleans, JSON text for objects, `null` for `undefined`                                                  |
| `longParam(value)`                                                                    | a `bigint` from the text of a `long`                                                                                     |
| `defaultValueToSqlLiteral(designType, value)`                                         | the `DEFAULT` of a column: `'it''s'`, `1` for `true`                                                                     |
| `emptyValueLiteral(field)`, `isFillValue(field, stored)`                              | the empty value of a [new required column](./sync#columns), and whether a default is this value                          |
| `defaultValueForType(designType)`                                                     | the same without lists and objects: `0` or `''`                                                                          |
| `foreignKeySql(quote, key)`                                                           | `FOREIGN KEY ("customerId") REFERENCES "customers" ("id") ON DELETE CASCADE`                                             |
| `refActionToSql(action)`                                                              | `"setNull"` becomes `SET NULL`                                                                                           |
| `derivedColumnExpr(dialect, field)`                                                   | the expression of a [derived column](./views#derived-columns)                                                            |
| `sqlStringLiteral(text)`, `unquoteSqlStringLiteral(sql)`                              | a text in quotes, and back                                                                                               |
| `sqlTimeZoneLiteral(zone)`                                                            | the name of a time zone in quotes, checked                                                                               |
| `jsonDollarPath(path)`, `quotedJsonPathSegments(path)`                                | `'$."a"."b"'` as a text in SQL, and the parts `"a"` and `"b"`                                                            |
| `regexToLike(…)`, `tryRegexToLike(…)`, `likeEscape(…)`, `parseRegexString(value)`     | [patterns for `LIKE`](./sql-engines#regex), and `{ pattern, flags }` of a `$regex`                                       |
| `integerSearchArms(…)`, `searchRankOrder(…)`                                          | conditions and order for a [text search](./search#numbers)                                                               |
| `geoWindowFromControls(…)`, `renameGeoDistance(row)`, `normalizeGeoPointValue(value)` | see [geo search](./search#geo)                                                                                           |
| `vectorMaxDistance(metric, score)`, `addVectorScore(row, metric)`                     | see [vector search](./search#vector)                                                                                     |
| `viewNumberReadsText(field, readsText)`                                               | whether a number in a view can arrive as text and needs `numericToNumber`                                                |
| `arithOverflowError()`, `numericOutOfRangeError()`                                    | errors for `mapQueryError`                                                                                               |
| `createFilterVisitor(dialect, options?)`                                              | the [visitor](./filters#visitor) behind `buildWhere`                                                                     |

### For statements of your own {#own-statements}

| Export                                                                                             | Meaning                                                                                                 |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `orderKeySql(dialect, expr, desc, nulls?)`, `nullsOrderSql(…)`, `nullsPlacementOf(…)`              | one part of an `ORDER BY`. In `orderKeySql`, `NULL` is the smallest value unless `nulls` says otherwise |
| `groupKeySql(dialect, controls, key)`                                                              | a name in `$groupBy`: the column, or the expression of a calendar period                                |
| `renderArith(…)`                                                                                   | the SQL of a [calculation](./aggregates#aggregate-expressions)                                          |
| `queryNodeToSql(…)`, `queryOpToSql(…)`                                                             | the SQL of a condition in a view                                                                        |
| `buildViewSelect(…)`                                                                               | the `SELECT` of a view without `CREATE VIEW`                                                            |
| `fromSourceSql(dialect, source)`, `fromSourceHint(source)`                                         | the text for `FROM` and the hint, if you use `viewReadSource`                                           |
| `insertManyColumns(rows)`, `writeLimitCount(bound)`, `AGG_FN_SQL`                                  | all columns of several rows, the checked `limit`, and the SQL names of the functions                    |
| `EMPTY_AND`, `EMPTY_OR`, `orFragment(parts, params)`                                               | a condition that is always true, always false, and parts joined with `OR`                               |
| `SQL_DEFAULT`                                                                                      | in `data` of `buildUpdate`: set the column to its `DEFAULT`                                             |
| `SEARCH_SOURCE_ALIAS`, `VECTOR_DISTANCE_ALIAS`, `GEO_DISTANCE_ALIAS`, `PARTITION_ROW_NUMBER_ALIAS` | the names that the builders use for the table and for their extra columns                               |

## Next steps

- [A SQL Adapter](./sql-adapter)
- [Other SQL Dialects](./sql-engines)
- [All Members](./capabilities) of the adapter
