# search (text, snippets, vectors)

```ts
await articles.search("green tea", { filter: { active: true }, controls: { $limit: 20 } }, "main"); // 3rd arg = index name
await articles.searchWithCount(text, q, indexName); // { data, count }
await articles.vectorSearch(vector, { controls: { $limit: 10 } }); // or vectorSearch("indexName", vector, q)
await articles.vectorSearchWithCount(vector, q); // { data, count }
```

Annotations → [annotations.md](annotations.md). Places → [geo-search.md](geo-search.md). URL controls → [http-query-syntax.md](http-query-syntax.md).

## Text search

| #   | Rule                                                                                                                                                                                                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Needs `@db.index.fulltext`. Fields with the SAME index name are searched together; **without a name every field gets an index of its own** (named after the field), and `search()` without an index name reads only the first. MongoDB allows one text index per collection: two are refused.                                                       |
| 2   | Name an index with the 3rd argument / `$index` (the declared name on every adapter). Unknown → `Search index "x" not found`.                                                                                                                                                                                                                        |
| 3   | **Over HTTP `$search` on a table without a text index and without `@db.column.searchable` is ignored: all rows come back.** `table.search()` refuses it (`INVALID_QUERY`, path `$search`, `Table "x" has no text search index`). The memory adapter has no text index at all: mark text fields with `@db.column.searchable` too if tests run on it. |
| 4   | An empty text finds nothing (`search`); an empty `$search=` in a URL is no search.                                                                                                                                                                                                                                                                  |
| 5   | Without `$sort`: relevance order, ties by primary key (Atlas: no fixed order); `$sort` replaces it. Rows carry no score field. Without `$limit`: all matches, on MongoDB `search()` / `geoSearch()` at most 1,000 (`searchWithCount` has no such limit).                                                                                            |
| 6   | `$rank: false` = same rows, no relevance: order of `$sort`, else primary key. Faster for broad terms on PostgreSQL (ranking reads every match), can be slower on Atlas. Vector and geo search refuse it.                                                                                                                                            |
| 7   | Weights (`@db.index.fulltext 'main', 3`): SQLite and MongoDB as given, PostgreSQL as four steps, MySQL, SQL Server and Atlas ignore them.                                                                                                                                                                                                           |
| 8   | `isSearchable()` = has a text index (a table with only a vector index → `false`). `getSearchIndexes()` lists vector indexes too.                                                                                                                                                                                                                    |
| 9   | Encrypted and `@db.writeOnly` fields cannot be in an index.                                                                                                                                                                                                                                                                                         |
| 10  | `$fuzzy` (0, 1, 2) works on MongoDB Atlas only, all others ignore it.                                                                                                                                                                                                                                                                               |

### Which words match {#terms}

|                                          | SQLite      | PostgreSQL         | MySQL              | SQL Server | MongoDB `$text`                                   |
| ---------------------------------------- | ----------- | ------------------ | ------------------ | ---------- | ------------------------------------------------- |
| Two words, default                       | both        | both               | any                | any        | any                                               |
| Word forms (`cup` finds `cups`), default | no          | English            | no                 | no         | English                                           |
| `"a phrase"`                             | yes         | only with `match`  | yes                | yes        | yes (required, other words only rank)             |
| `a\|b` alternatives                      | yes         | yes                | yes                | yes        | yes, refused with `match 'all'` (`NOT_SUPPORTED`) |
| `word*`                                  | yes         | `*` ignored        | with `match 'all'` | yes        | `*` ignored                                       |
| `-word`                                  | `-` ignored | with `match 'all'` | `-` ignored        | plain text | yes, not with `match 'all'`                       |
| `or`                                     | plain word  | with `match 'all'` | no                 | plain text | no                                                |

- A sign that is ignored is dropped: `tea -green` then FINDS green tea. PostgreSQL without `@db.index.fulltext.match` ignores quotes too.
- User input never causes a syntax error.
- `|` = one group of alternatives (spaces around it do not matter): `cup|mug tea` = `tea` and one of the two. On MongoDB a phrase inside a group stays required; on PostgreSQL a phrase in a group needs `match`. In the search without an index `|` is a plain character.
- Stop words (`the`) are not indexed on PostgreSQL, MySQL, SQL Server, MongoDB: a term of only such words finds nothing. MySQL also leaves out words of one or two letters.
- SQL Server finds new and changed rows only a few seconds later: `waitForSearchIndex()` in tests and imports → [adapters-mssql.md](adapters-mssql.md).
- Whole words only; parts of words → `@db.column.searchable`.

### `@db.index.fulltext.language` / `.match`

On the interface: for all indexes, or with a 2nd argument for one index (wins).

- **language** (`english`, `german`, … or `none`): PostgreSQL and MongoDB all; SQLite only English, others need `ftsTokenizers` (else words as written + sync warning); MySQL ignores it (warning); SQL Server all (Finnish / Hungarian need 2025 or Azure SQL; words as written without the annotation); Atlas has its own settings. A change rebuilds the index at the next sync.
- **match** `'all'` / `'any'`. Without it SQLite / PostgreSQL need all words, MySQL / SQL Server / MongoDB any. Set both annotations for the same behaviour on several databases. MongoDB with `'all'` compares each word as written (no word forms).
- One language per index. Several languages → one field + index per language (PostgreSQL, SQLite with a tokenizer). MongoDB: a document field named `language` sets the language of that document and refuses unknown values. PostgreSQL: `textSearchConfigs` replaces a configuration.

### Numbers

- A whole-number field in a text index matches when the term is exactly that number (`101`, `-12`; not `007`, `+5`, `1.5`, `invoice 101`, `101|102`). Such rows come first (not on Atlas). No weight.
- It must be the primary key or the first field of a plain / unique index (compile error otherwise). Allowed: `number.int` and sizes, `@expect.int`, counted keys. In a list of objects: MongoDB only.
- `@db.column.searchable 'prefix'` = first digits → [annotations.md § Integer prefix search](annotations.md#integer-prefix-search).

### Without an index

`@db.column.searchable` on text or whole-number fields: over HTTP `$search` looks for the literal text ANYWHERE in them, ignoring case, by a full scan (integers: anywhere in the digits; `'prefix'` uses an index). HTTP only, on every database, and only while the table has NO text index. `search()` in code throws. Hidden fields take no part; if no field can match the term, the answer is empty. Encrypted / write-only fields cannot be marked.

## Snippets: `$snippet` {#snippets}

`search(text, { controls: { $snippet: "body:32" } })` or `?$search=cough&$snippet=body:32` (size in words 1–64, default 20) → every row has `$snippet: TDbSnippetPart[]` (`{ text: string; hit?: true }`, from `@atscript/db` and `@atscript/db-client`).

- SQLite, PostgreSQL, MongoDB Atlas. MySQL, SQL Server, MongoDB `$text`, memory (HTTP) and the search without an index → `NOT_SUPPORTED`, path `$snippet`.
- The field must be a TEXT member of the index that is searched, not inside a list of objects → else `INVALID_QUERY`. It need not be in `$select`.
- `[]` when the field itself has no hit (found by another field or by number): show something else.
- Parts are the stored text AS IS, HTML included: render with text interpolation, NEVER `v-html` / `innerHTML`.
- `…` marks where text was cut. The databases choose the part differently: never assert an exact window.
- Refused with `$groupBy` / `$count`, and in any read that is no text search. On Atlas a filter, `$sort`, `$skip` or `$rank: false` makes it compute snippets for more rows than the page.
- HTTP: only a field the caller could select (`hasField` / `transformProjection` hidden → `UNKNOWN_FIELD`; write-only → `FIELD_WRITE_ONLY`). `/meta` lists `snippet` in `crud.query` / `crud.pages` only when the caller can get one.

## Vector search

```atscript
@db.search.vector 1536, 'cosine', 'content'   // length, metric (cosine | euclidean | dotProduct), index name
@db.search.vector.threshold 0.7
embedding: db.vector
@db.search.filter 'content'                   // vector index NAME, repeatable
categoryId: string
```

| #   | Rule                                                                                                                                                                                                                                                                                                                                                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Needs pgvector (sync installs it if it may) / SQLite with `sqlite-vec` and `vector: true` / MongoDB Atlas / SQL Server 2025 or Azure SQL (an exact scan, no index). MySQL, memory and SQL Server 2022 store vectors, `vectorSearch()` → `NOT_SUPPORTED`.                                                                                                 |
| 2   | The index name is the 3rd argument of the annotation, else the field name. `vectorSearch("name", …)` and `$vector=name` take the INDEX name, not the field. Without a name: the first index.                                                                                                                                                             |
| 3   | A vector of another length is refused on every adapter: stored → validation error of the field, code `VECTOR_LENGTH` (`Expected a vector of 3 numbers, got 2`); searched → `INVALID_QUERY`, path `$vector`.                                                                                                                                              |
| 4   | Without `$limit` 20 rows. Nearest first; `$sort` works on MongoDB only, others ignore it. Rows without a vector are never found.                                                                                                                                                                                                                         |
| 5   | Every row has `$score`, higher = nearer, same scale everywhere: cosine `(1 + cos) / 2`, euclidean `1 / (1 + d)`, dotProduct `(1 + dot) / 2` (only for vectors of length 1; SQLite treats it as cosine). Always there under any `$select`, cannot be named in it, not in `/meta`.                                                                         |
| 6   | `$threshold` (query) over `@db.search.vector.threshold` (model) = lowest `$score`, `0` switches it off. It applies before paging and count: never filter by `$score` yourself. Not finite → `INVALID_QUERY`.                                                                                                                                             |
| 7   | Filters: PostgreSQL applies all before the search (pgvector < 1.0: may return fewer rows without `hnsw.iterative_scan`). MongoDB: simple conditions on `@db.search.filter` fields before, others after. SQLite: `=` on a text / `long` / `boolean` field with `@db.search.filter` before, others among the 4,096 nearest. After = the page can be short. |
| 8   | `count`: every match. SQLite looks at 4,096 rows at most (`$skip + $limit` too); MongoDB counts only the rows the search looked at (about `$limit`) → no page numbers from it.                                                                                                                                                                           |
| 9   | PostgreSQL: a vector of more than 2,000 numbers gets no index (sync warns), the search reads every row.                                                                                                                                                                                                                                                  |
| 10  | HTTP: `?$search=text&$vector=name`; the controller overrides `computeEmbedding(text, index)`, else 501. `$vector` without `$search` is ignored (all rows). Every request calls your model: limit who may do it.                                                                                                                                          |
| 11  | A read without `$select` returns the whole vector: `$select: { embedding: 0 }`. SQLite rounds to float32.                                                                                                                                                                                                                                                |

Docs: https://db.atscript.dev/search/ , https://db.atscript.dev/search/vector-search
