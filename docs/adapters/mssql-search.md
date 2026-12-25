---
description: "Text search on SQL Server: what it needs, why new rows are found a few seconds later, waitForSearchIndex, one full-text index per table, languages, stop words, the search syntax and its limits. Vector and geo search on SQL Server."
---

# Full-Text and Vector Search on SQL Server

[Text search](/search/) uses the full-text search of SQL Server. Sync creates one full-text index per table, which holds all its `@db.index.fulltext` groups. Read [about the delay](#delay) before you write tests: a new row is not found at once.

## What it needs {#setup}

- **The Full-Text Search feature of SQL Server.** It is an optional part of the server, chosen when the server is installed. Without it, sync creates no full-text index, and the table works as one without a full-text index (next item). Only a search that is the very first query of your app answers `NOT_SUPPORTED`: `Full-Text Search is not installed on this SQL Server`.
- **A primary key of one field.** On other tables `@db.index.fulltext` is not used: `$search` searches the [`@db.column.searchable`](/search/fallback) fields (a match anywhere in the text), and without such fields the table is not searchable.

<!-- AZURE: Azure SQL Database has Full-Text Search built in (IsFullTextInstalled = 1 in the master probe); the pass checks search and its timing there. -->

## New rows are found a few seconds later {#delay}

SQL Server's full-text index takes in changes in the background, usually within five seconds. Until then a new row is not found, and a changed row is still found by its old words. A deleted row is never returned.

For tests and imports, wait until the index has caught up:

```ts
import type { MssqlAdapter } from "@atscript/db-mssql";
import { db, products } from "./db.js";
import { Product } from "./shop.as.js";

await products.insertMany(newProducts);
await (db.getAdapter(Product) as MssqlAdapter).waitForSearchIndex();

await products.search("teapot", {}); // finds the new products
```

| Option       | Default | Meaning                                                                   |
| ------------ | ------- | ------------------------------------------------------------------------- |
| `timeoutMs`  | `60000` | throws after this time, with the number of changes that are still pending |
| `intervalMs` | `100`   | how often it asks the server                                              |

- **Call it outside a transaction.** It waits for the changes of every session, also those that are not committed yet. In a transaction it waits for your own changes, until its timeout.
- An open transaction of another session, or steady writes elsewhere in the table, keep it waiting until its timeout too.
- On a table without a full-text index it returns at once.

Writes and searches never wait by themselves.

## One index per table {#one-index}

SQL Server has one full-text index per table. Several `@db.index.fulltext` groups share it, and each search reads the fields of its own group. Two things follow:

- **One language per field.** A field in two groups with different languages is indexed in the language of the first group. Sync warns, for example: `fulltext index "names_de": "name" is indexed in english (index "catalog"); SQL Server keeps one language per column`.
- **One list of stop words per table.** If the language of any group is `none`, stop words stay searchable in every group. Sync warns about this too.

A full-text index that you made yourself on the table, in a catalog of your own, is left alone. If the model wants one there, the sync of the table fails, because SQL Server allows only one.

## What a search finds {#matching}

| Feature                                                    | On SQL Server                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Several words                                              | one of them is enough, best matches first. [`@db.index.fulltext.match 'all'`](/search/languages#match) requires all                         |
| [Languages](/search/languages)                             | all of the list. `run` then finds "running" and "runs". Without the annotation, words are matched as written: `running` does not find `run` |
| `@db.index.fulltext.language 'none'`                       | every word is searchable, without other forms                                                                                               |
| Finnish and Hungarian                                      | need SQL Server 2025 or Azure SQL                                                                                                           |
| [Weights](/search/ranking#weights)                         | ignored: all fields count the same                                                                                                          |
| [Snippets](/search/snippets)                               | refused with `NOT_SUPPORTED`, as on MySQL. SQL Server has no highlighter                                                                    |
| `"a phrase"`                                               | yes                                                                                                                                         |
| Beginning of a word, `tea*`                                | yes                                                                                                                                         |
| [Alternatives, `milk\|coffee`](/search/terms#alternatives) | yes                                                                                                                                         |
| `AND`, `OR`, `NOT`, `-`, parentheses                       | plain text                                                                                                                                  |
| [Numbers](/search/numbers)                                 | yes. Numbers in a text are read as numbers: `02946` and `2946.0` find a row whose text says `2946`                                          |

On SQL Server 2022, a group in Finnish or Hungarian is indexed without a language, so it finds no other forms of a word. Sync warns:

```text
[atscript/db-mssql] fulltext index "catalog": this SQL Server has no finnish word breaker (LCID 1035) — its fields are indexed without a language (no word forms)
```

<!-- AZURE: Finnish and Hungarian word breakers on Azure SQL (sys.fulltext_languages) are checked in the pass. -->

### Stop words {#stop-words}

Without `@db.index.fulltext.language`, very common English words such as `the` and `of`, and single letters, are not in the index. A language has its own list. A search for only such words finds nothing.

With `match 'all'`, a stop word is left out instead of matching nothing, so `the green tea` still finds texts with "green" and "tea". A word made only of stop words is left out too. But SQL Server keeps some such words whole, in English `C#`, `C++`, `it's` and `I'm` (but not `F#`). A search for them with `'all'` also returns rows without them.

## Limits {#limits}

- **A search text has a size limit:** what SQL Server takes as one search condition, 4,000 characters once written out. That is about 100 words in a language with word forms, about 300 without. A longer one is refused with `INVALID_QUERY`, a `400`: `The search text is too long for SQL Server full-text search`.
- **Some schema changes build the full-text index again:** changing the type of a searched field (its length too, also the length that an added or removed plain index gives it), dropping the field, or changing the primary key. Until SQL Server has filled the index again, searches miss rows. A change of the [language](/search/languages#language) builds it again as well.
- **A `$search` that comes before the first sync** fails with `NOT_SUPPORTED`: `The full-text index of "products" is missing — run schema sync`.

## Vector search {#vector-search}

[Vector search](/search/vector-search) needs a server with the `VECTOR` type: SQL Server 2025 or Azure SQL. There each `@db.search.vector` field is a `VECTOR(n)` column. Nothing needs to be installed.

<!-- AZURE: the VECTOR type and VECTOR_DISTANCE on Azure SQL are checked in the pass. -->

- **The search compares the query with every row.** It is exact, without a vector index: quick for tens of thousands of rows, slower beyond.
- **All three metrics** work: `cosine`, `euclidean` and `dotProduct`.
- **Vectors are stored as 32-bit numbers**, so they read back with about 7 significant digits. A number beyond that range is refused with a `400`.
- **A vector has at most 1,998 numbers.**
- **A vector field has no empty value.** Sync adds a required vector field only to an empty table, and makes an optional one required only when every row has a vector. Otherwise it refuses the change and says what to do: add the field as optional, sync, fill in the vectors, then make it required.
- **On SQL Server 2022** vector fields are stored as JSON text, and the table is not vector-searchable. `vectorSearch()` answers `NOT_SUPPORTED`: `Vector search needs SQL Server 2025 or Azure SQL`. After an upgrade of the server, the next sync turns the column into `VECTOR(n)`, and the values stay.

## Geo search {#geo-search}

[Geo search](/search/geo-search) works on every version, with nothing to install. Points are stored as `geography`.

- **Distances are meters on the WGS 84 ellipsoid**, as on PostgreSQL. MySQL and SQLite use a sphere, so their distances differ by up to about 0.5 %.
- **`@db.index.geo` becomes a spatial index**, also on an optional field. SQL Server builds one only on a table with a primary key of at most 895 bytes, by the declared types of its fields. A text part of the key takes 2 bytes per character: two `string` key fields without a length take 1,020 bytes, while one `string` key with `@expect.maxLength` up to 447 fits. On other tables, geo search reads every row, and sync warns: `geo index "<name>" on "<table>": SQL Server builds a spatial index only on a table with a clustered primary key …`.
- **Pass `$maxDistance` on large tables.** Without it, SQL Server reads every row and sorts by distance, about one second per million rows, because it rates that cheaper than the spatial index. With `$maxDistance` it uses the index. The results are the same either way. PostgreSQL behaves the same.

## Next steps

- [Languages and Matching](/search/languages)
- [What a Search Term Can Contain](/search/terms)
- [SQL Server](./mssql): versions and column types
