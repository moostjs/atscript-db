---
description: "All @db annotations in tables: where each one stands, its values, what it does, and the page that explains it."
---

# Annotation Reference

This page lists every annotation of Atscript DB, with a link to the page that explains it. `dbPlugin()` adds those that work with all databases, and the plugins of [PostgreSQL](#postgresql), [MySQL](#mysql), [SQL Server](#mssql) and [MongoDB](#mongodb) add the others ([Installation](/guide/setup#annotations-of-one-database)).

- **At** says where the annotation stands: over an interface, or over a field.
- `value?` can be left out.
- Which annotations a field takes along when it refers to another field is on [References and `annotate` Blocks](./annotation-rules).

## Tables {#tables-columns}

| Annotation                                 | At        | Meaning                                                                                                                   |
| ------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `@db.table name?`                          | interface | A [table](/api/tables). Without a name it is called like the interface                                                    |
| `@db.table.renamed 'old'`                  | interface | The former name, so that [sync](/sync/rename#table) renames the table                                                     |
| `@db.table.preferredId.uniqueIndex index?` | interface | [A unique field as the id](/api/tables#preferred-identifier) of a row, instead of the primary key                         |
| `@db.table.appendOnly`                     | interface | Rows are inserted and read, [never changed or deleted](/api/append-only)                                                  |
| `@db.table.ownedBy 'field'`                | interface | [Whose a row is](/api/row-owner): the table gives rows only for one owner, or for all on purpose. Can be repeated         |
| `@db.table.filterable 'manual'`            | interface | Clients filter only by [fields that you mark](/http/query-gate). The default is `'auto'`                                  |
| `@db.table.sortable 'manual'`              | interface | The same for sorting                                                                                                      |
| `@db.schema 'name'`                        | interface | The [schema](/api/tables#database-schemas) of the table                                                                   |
| `@db.space 'name'`                         | interface | The [database](/sync/model-manifest) of the table, in an app with several                                                 |
| `@db.sync.method 'recreate'` or `'drop'`   | interface | What [sync](/sync/change-types#recreate) does when a change needs a new table: copy the rows, or **delete them**          |
| `@db.depth.limit n`                        | interface | How many levels of [related rows](/relations/deep-operations#depth-limit) one write may contain. The default is `0`: none |

`@meta.id` marks the [primary key](/api/tables). It belongs to [Atscript](https://atscript.dev/packages/typescript/annotations-reference), like `@expect.array.key`, the key of [an item in a list](/api/array-patches#keyed-object-arrays).

## Columns {#columns}

| Annotation                                     | At    | Meaning                                                                          |
| ---------------------------------------------- | ----- | -------------------------------------------------------------------------------- |
| `@db.column 'name'`                            | field | The [name in the database](/api/tables#custom-column-names)                      |
| `@db.column.renamed 'old'`                     | field | The former name, so that [sync](/sync/rename) renames the column                 |
| `@db.column.precision digits, scale`           | field | [Digits of a decimal](/api/exact-numbers#precision): `18, 2`                     |
| `@db.column.collate 'nocase'`                  | field | [How text is compared](/api/collation): `'binary'`, `'nocase'` or `'unicode'`    |
| `@db.column.derived`                           | field | [A value inside a JSON field](/api/derived-columns) as a column of its own       |
| `@db.column.dimension`, `@db.column.measure`   | field | [Totals](/api/dimensions) may group by it, or calculate with it                  |
| `@db.column.filterable`, `@db.column.sortable` | field | Clients may filter or sort by it, on a table with [`'manual'`](/http/query-gate) |
| `@db.sort.nulls 'first'` or `'last'`           | field | Where [empty values](#db-sort-nulls) stand when a query sorts by it              |
| `@db.json`                                     | field | Store the object [in one JSON column](/api/storage)                              |
| `@db.ignore`                                   | field | [No column](/api/tables#excluding-fields), the field is part of the type only    |
| `@db.encrypted`                                | field | Store it [encrypted](/api/encryption)                                            |
| `@db.writeOnly`                                | field | Clients can write it, but [never read it](/http/write-only)                      |

<a id="db-sort-nulls"></a>`@db.sort.nulls` holds for every [`$sort`](/api/sort-and-page#nulls) by the field, up and down, also in totals. A query wins over it with `$nulls` or `?$sort=shippedAt:first`. On a required field the compiler warns that it has no effect. On an object, a list, a JSON or an encrypted field it is an error, because you cannot sort by these.

## Defaults and automatic values {#defaults}

| Annotation                     | At    | Meaning                                                                 |
| ------------------------------ | ----- | ----------------------------------------------------------------------- |
| `@db.default value`            | field | A [fixed value](/api/defaults#static-defaults): `'new'`, `0`, `true`    |
| `@db.default.increment start?` | field | [Count up](/api/defaults#generated-defaults). For `number` and `long`   |
| `@db.default.uuid`             | field | A random UUID. For `string`                                             |
| `@db.default.now`              | field | The time of the insert. For a timestamp or a `string`                   |
| `@db.default.store`            | field | The value comes [from a store of your own](/api/defaults#default-store) |
| `@db.onUpdate.now`             | field | The time of the [last change](/api/update-stamps#on-update)             |
| `@db.onUpdate.inc`             | field | [Counts the changes](/api/update-stamps#on-update-inc)                  |

## Writes {#write-lifecycle}

| Annotation                   | At    | Meaning                                                                                                       |
| ---------------------------- | ----- | ------------------------------------------------------------------------------------------------------------- |
| `@db.writable.create`        | field | Set by the insert, [never changed](/api/write-lifecycle) afterwards                                           |
| `@db.writable.update`        | field | [Not set by the insert](/api/write-lifecycle), only by updates                                                |
| `@db.patch.strategy 'merge'` | field | A change keeps the [other fields of the object](/api/update-patch#merge-strategy). The default is `'replace'` |
| `@db.column.version`         | field | The [version of the row](/api/versioning), to notice changes by others                                        |
| `@db.column.version.exempt`  | field | A change of this field [does not raise the version](/api/version-exempt)                                      |
| `@db.column.version.token`   | field | The version is [a text from the store](/api/version-tokens)                                                   |

`@normalize.trim`, `@normalize.lowercase` and [the others of this kind](https://atscript.dev/packages/typescript/annotations-reference#normalize-annotations-normalize) belong to Atscript. What they do in a table is on [Trim and Lowercase Values](/api/normalization).

## Indexes and search {#indexes}

| Annotation                                                         | At        | Meaning                                                                                                                     |
| ------------------------------------------------------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `@db.index.plain name?, 'asc'` or `'desc'`                         | field     | An [index](/api/indexes). The same name at several fields makes one index                                                   |
| `@db.index.unique name?, message?`                                 | field     | [No two rows](/api/indexes#unique-index) with the same value. The message is [your error text](/api/indexes#unique-message) |
| `@db.index.fulltext name?, weight?`                                | field     | [Text search](/search/), with a [weight](/search/ranking#weights). At a whole number: [search by number](/search/numbers)   |
| `@db.index.fulltext.language 'english', index?`                    | interface | The [language](/search/languages#language) of the text                                                                      |
| `@db.index.fulltext.match 'all'` or `'any', index?`                | interface | Must [all words](/search/languages#match) be there, or one                                                                  |
| `@db.index.geo name?`                                              | field     | [Search nearby](/search/geo-search). For `db.geoPoint`                                                                      |
| <a id="search"></a>`@db.search.vector dimensions, metric?, index?` | field     | [Search by meaning](/search/vector-search). The metric is `'cosine'` (default), `'euclidean'` or `'dotProduct'`             |
| `@db.search.vector.threshold value`                                | field     | The [lowest score](/search/vector-search#threshold), 0 to 1                                                                 |
| `@db.search.filter index`                                          | field     | Vector searches [filter by it](/search/vector-search#pre-filtering) before they search                                      |
| `@db.column.searchable`                                            | field     | `$search` [without an index](/search/fallback), for clients                                                                 |
| `@db.column.searchable 'prefix'`                                   | field     | Find a whole number by [its first digits](/search/numbers#integer-prefix)                                                   |

## Relations {#relations}

| Annotation                       | At    | Meaning                                                                                                                                              |
| -------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.rel.FK alias?`              | field | A [foreign key](/relations/foreign-keys). In a form: [pick a value from there](./value-help#foreign-key)                                             |
| `@db.rel.to alias?`              | field | The [one related row](/relations/navigation#db-rel-to)                                                                                               |
| `@db.rel.from alias?`            | field | The [list of rows](/relations/navigation#db-rel-from) that point here                                                                                |
| `@db.rel.via Table`              | field | Related rows [through a table between](/relations/many-to-many)                                                                                      |
| `@db.rel.onDelete 'rule'`        | field | What happens when [the other row is deleted](/relations/referential-actions): `'cascade'`, `'restrict'`, `'setNull'`, `'setDefault'` or `'noAction'` |
| `@db.rel.onUpdate 'rule'`        | field | The same when [its key changes](/relations/referential-actions#db-rel-onupdate)                                                                      |
| `` @db.rel.filter `condition` `` | field | [Only some](/relations/navigation#db-rel-filter) of the related rows                                                                                 |
| `@db.rel.filterable`             | field | Clients may [filter by the relation](/relations/navigation#db-rel-filterable)                                                                        |
| `@db.rel.store`                  | field | A relation [that the store knows](/relations/navigation#db-rel-store), without a foreign key                                                         |

## Views {#views}

| Annotation                                            | At        | Meaning                                                                                                                                       |
| ----------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.view name?`                                      | interface | A [view](/views/). Without `@db.view.for` it is one that [exists already](/views/view-types#external-views)                                   |
| `@db.view.for Table`                                  | interface | The [table or view](/views/define) that it reads                                                                                              |
| ``@db.view.joins Table, `condition`, 'left', order?`` | interface | [Another table](/views/joins). The kind is `'inner'` (default) or `'left'`. With an order: [only the first row](/views/joins#first-row-joins) |
| `` @db.view.filter `condition` ``                     | interface | [Only some rows](/views/define#filters)                                                                                                       |
| `` @db.view.having `condition` ``                     | interface | [Only some groups](/views/aggregation-views#filter-and-having)                                                                                |
| `@db.view.materialized`                               | interface | [Store the rows](/views/view-types#materialized-views). PostgreSQL only, elsewhere a normal view                                              |
| `@db.view.writable`                                   | interface | Writes [go to the table](/views/writable-views) of the view                                                                                   |
| `@db.view.renamed 'old'`                              | interface | The former name, for [sync](/sync/rename#a-view)                                                                                              |
| `@db.alias Table`                                     | type      | A second name, to [join the same table twice](/views/joins#join-aliases-and-self-joins)                                                       |

### Totals and calculated fields {#aggregation}

These stand at the fields of a view:

| Annotation                                   | At    | Meaning                                                                                             |
| -------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------- |
| `@db.agg.sum 'field'`, `@db.agg.avg 'field'` | field | [Sum or average](/views/aggregations) of a field of the table                                       |
| `@db.agg.min 'field'`, `@db.agg.max 'field'` | field | Smallest or largest value                                                                           |
| `@db.agg.count field?`                       | field | Number of rows, or of rows with a value in the field                                                |
| `@db.agg.countDistinct 'field'`              | field | Number of different values                                                                          |
| `` @db.compute `expression` ``               | field | [Calculated by the database](/views/computed-columns) from other fields of the view                 |
| `@db.compute.host field?`                    | field | [Filled by your server](/views/host-computed) after the read. One line for each field that it needs |

Each `@db.agg.*` takes a condition as its second value, for [only some rows](/views/aggregations#conditional-aggregates): `` @db.agg.sum 'total', `status = 'paid'` ``. The other fields of the view are the groups.

## Amounts and units {#quantity-tagging-currency-unit}

| Annotation                              | At    | Meaning                                                                                        |
| --------------------------------------- | ----- | ---------------------------------------------------------------------------------------------- |
| `@db.amount.currency 'EUR'`             | field | The [currency](/api/quantities) of all rows. For `decimal`                                     |
| `@db.amount.currency.ref 'field'`       | field | The currency stands in another field of the row                                                |
| `@db.amount.minor 'EUR', digits?`       | field | The amount counts [cents](/api/quantities#minor) of this currency. For `number.int` and `long` |
| `@db.amount.minor.ref 'field', digits?` | field | The same, with the currency in another field                                                   |
| `@db.unit 'kg'`                         | field | The [unit](/api/quantities) of all rows                                                        |
| `@db.unit.ref 'field'`                  | field | The unit stands in another field of the row                                                    |

## HTTP {#http}

| Annotation                | At        | Meaning                                                                                                                                                         |
| ------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.http.path '/orders'` | interface | The [path of the controller](/http/routes), if you give it none in the code                                                                                     |
| `@db.http.offline 'all'?` | interface | Rows that a user has seen may [lie on the device](/http/offline) for the time without a network. With `'all'`: the whole table, for one with at most 5,000 rows |

<a id="normalization-contract"></a>A client reads the path in [`/meta`](/http/routes#value-help). There it is always complete, `/api/orders` for example: with all prefixes, a `/` at the start and none at the end, whatever you write in the model.

`@ui.valueHelp` and `@ui.dict.*` come from [`@atscript/ui`](https://ui.atscript.dev/forms/annotations#foreign-keys-asref-value-help): see [Value Help](./value-help) and [Serve a Dictionary](/http/dictionaries#hints).

## PostgreSQL {#postgresql}

These need `PostgresPlugin()`. More on [PostgreSQL](./postgresql).

| Annotation                  | At                 | Meaning                                                     |
| --------------------------- | ------------------ | ----------------------------------------------------------- |
| `@db.pg.type 'INET'`        | field              | The type of the column                                      |
| `@db.pg.schema 'auth'`      | interface          | The schema. `@db.schema` does the same on several databases |
| `@db.pg.collate 'tr-x-icu'` | interface or field | A collation of PostgreSQL. Wins over `@db.column.collate`   |

## MySQL {#mysql}

These need `MysqlPlugin()`. More on [MySQL](./mysql).

| Annotation                               | At                 | Meaning                                                                      |
| ---------------------------------------- | ------------------ | ---------------------------------------------------------------------------- |
| `@db.mysql.type 'MEDIUMTEXT'`            | field              | The type of the column                                                       |
| `@db.mysql.unsigned`                     | field              | Only positive values. The field must be an integer type such as `number.int` |
| `@db.mysql.engine 'InnoDB'`              | interface          | The storage engine                                                           |
| `@db.mysql.charset 'utf8mb4'`            | interface or field | The character set                                                            |
| `@db.mysql.collate 'utf8mb4_bin'`        | interface or field | A collation of MySQL. Wins over `@db.column.collate`                         |
| `@db.mysql.onUpdate 'CURRENT_TIMESTAMP'` | field              | MySQL sets the time, also [for changes past Atscript DB](./mysql-time)       |

## SQL Server {#mssql}

These need `MssqlPlugin()`. More on [SQL Server](./mssql#mssql-specific-annotations).

| Annotation                                        | At    | Meaning                                                                       |
| ------------------------------------------------- | ----- | ----------------------------------------------------------------------------- |
| `@db.mssql.type 'NVARCHAR(100)'`                  | field | The type of the column, written [with its size](./mssql-schema#type-override) |
| `@db.mssql.collate 'Latin1_General_100_CS_AS_SC'` | field | A collation of SQL Server. Wins over `@db.column.collate`                     |

## MongoDB {#mongodb}

These need `MongoPlugin()`. More on [MongoDB](./mongodb).

| Annotation                                                                                              | At        | Meaning                                                                         |
| ------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------- |
| `@db.mongo.collection`                                                                                  | interface | The [`_id` is the primary key](./mongodb#id)                                    |
| `@db.mongo.capped bytes, documents?`                                                                    | interface | [Keeps only the newest rows](./mongodb-schema#capped)                           |
| `@db.mongo.timeseries step?`                                                                            | interface | A [time series](./mongodb-time-series)                                          |
| `@db.mongo.timeseries.expireAfter n, 'day'`                                                             | interface | How long it [keeps a row](./mongodb-time-series#model)                          |
| `@db.mongo.timeseries.time`, `@db.mongo.timeseries.key`                                                 | field     | The time of the row, and what the rows are [read by](./mongodb-time-series#key) |
| `@db.mongo.search.static analyzer?, fuzzy?, index?, strategy?`                                          | interface | An index of [Atlas Search](./mongodb-atlas-search#static)                       |
| `@db.mongo.search.text analyzer?, index?`                                                               | field     | Is searched by [whole words](./mongodb-atlas-search#static)                     |
| `@db.mongo.search.autocomplete index?, tokenization?, minGrams?, maxGrams?, foldDiacritics?, analyzer?` | field     | Is searched [as the user types](./mongodb-atlas-search#autocomplete)            |
| `@db.mongo.search.dynamic analyzer?, fuzzy?`                                                            | interface | Atlas Search over [all text fields](./mongodb-atlas-search#dynamic)             |

## Types {#types}

The plugins also add these types:

| Type                    | Value                           | Page                                       |
| ----------------------- | ------------------------------- | ------------------------------------------ |
| `db.vector`             | a list of numbers               | [Vector Search](/search/vector-search)     |
| `db.geoPoint`           | `[longitude, latitude]`         | [Geo Search](/search/geo-search)           |
| `db.currencyCode`       | a text such as `EUR`            | [Amounts and Units](/api/quantities)       |
| `mongo.objectId`        | a text of 24 hexadecimal digits | [MongoDB](./mongodb#objectid)              |
| `mongo.timeseries.time` | milliseconds                    | [Time Series](./mongodb-time-series#model) |

## Help in the editor {#editor-support}

The [VS Code extension](https://atscript.dev/packages/vscode/) completes the names of tables and fields in these annotations, shows wrong ones, and jumps to the definition. Which names an argument can use:

| Argument                                             | Names                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------ |
| `@db.view.filter`, condition of `@db.agg.*`          | fields of the table of the view and of all joined tables                 |
| `@db.view.joins`, condition                          | the joined table, the table of the view, and the tables joined above     |
| `@db.view.joins`, order                              | the joined table                                                         |
| `@db.view.having`, `@db.compute`, `@db.compute.host` | fields of the view itself                                                |
| `@db.agg.*`, field                                   | fields of the table of the view                                          |
| `@db.rel.filter`                                     | fields of the related table, and of the table between with `@db.rel.via` |

How to write the conditions is on [Conditions in the Model](/api/query-expressions).
