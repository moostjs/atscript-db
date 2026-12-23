# mongo-annotations

Requires the Mongo plugin in `atscript.config`:

```ts
import { MongoPlugin } from "@atscript/db-mongo/plugin";
plugins: [ts(), dbPlugin(), MongoPlugin()];
```

## Collection-level

| Annotation                         | Args                                                                       | Effect                                                                                                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@db.mongo.collection`             | —                                                                          | Mark as Mongo collection. Auto-injects `_id: mongo.objectId` when the interface has no `@meta.id`.                                                           |
| `@db.mongo.capped`                 | `size: number, max?: number`                                               | Capped collection (bytes; optional doc limit).                                                                                                               |
| `@db.mongo.timeseries`             | `step?: 'second' \| 'minute' \| 'hour' \| 'day'`                           | Time series collection; insert-only on every DB. Needs one `mongo.timeseries.time` field. → [adapters-mongo.md § Time series](adapters-mongo.md#time-series) |
| `@db.mongo.timeseries.expireAfter` | `value: number, unit: 'second' \| 'minute' \| 'hour' \| 'day'`             | MongoDB deletes rows this long after their time (max 50 years).                                                                                              |
| `@db.mongo.search.dynamic`         | `analyzer?: string, fuzzy?: number`                                        | Dynamic Atlas Search index (indexes all string fields). Refused (compile + metadata build) when the collection has any `@db.encrypted` field.                |
| `@db.mongo.search.static`          | `analyzer?: string, fuzzy?: number, indexName?: string, strategy?: string` | Named static Atlas Search index. Combine with `@db.mongo.search.text` / `.autocomplete` on fields. `strategy` locks the query shape (see below).             |

## Field-level

| Annotation                      | Args                                                                                                                           | Effect                                                                                                                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.mongo.search.text`         | `analyzer?: string, indexName?: string`                                                                                        | Include field in a named static Atlas Search index as a **word-matched** (`string`) field.                                                                                                                              |
| `@db.mongo.search.autocomplete` | `indexName?: string, tokenization?: string, minGrams?: number, maxGrams?: number, foldDiacritics?: boolean, analyzer?: string` | Include field as a **prefix/typeahead** (`autocomplete`) field, double-mapped as `string` so exact-word hits still rank. `tokenization`: `edgeGram` (prefix, default) / `nGram` (substring) / `rightEdgeGram` (suffix). |
| `@db.mongo.timeseries.time`     | —                                                                                                                              | Time field of a time series, on a `number.timestamp`; the type `mongo.timeseries.time` brings it.                                                                                                                       |
| `@db.mongo.timeseries.key`      | —                                                                                                                              | Key of a time series (`metaField`): scalar or object, required, at most one.                                                                                                                                            |

`analyzer` (every search annotation): any Atlas analyzer name — completion lists the built-in `lucene.*` ones, the list is not closed. An analyzer Atlas refuses fails the schema sync as an index error. No Atlas Search (standalone server: `listSearchIndexes` fails) → search indexes skipped.

### Search behavior is declared, not query-time

The index's matching behavior is **locked in the annotation** — that is how Atlas itself works (the tokenization/analyzer/fuzzy are baked into the index at build time). A `$search` request just sends a term; the index runs the behavior you declared:

- `fuzzy` (`0`/off · `1` · `2`) on `@db.mongo.search.static`/`.dynamic` is **query-time typo tolerance** applied to the emitted operator (not stored in the index definition). Override per request with the `$fuzzy` control. A whole-number term (`180`, `-12`) on an index with integer members (`@db.index.fulltext` integer fields) runs without the declared fuzzy — one edit would also match text such as `10`; a request `$fuzzy` still applies.
- `strategy` on `@db.mongo.search.static` fixes the query shape:
  - `compound` (default) → wildcard `text` clause **plus** one `autocomplete` clause per autocomplete field (exact ranks above prefix). Degrades to plain `text` when the index has no autocomplete field.
  - `autocomplete` → **prefix/typeahead only** (autocomplete fields, no word-match clause). A single autocomplete field emits one `autocomplete` operator; several emit a `compound.should` of them.
  - `text` → **word matching only** — a single `text` operator over all string-mapped fields (autocomplete fields match via their companion `string` mapping).

### Variants: one index per behavior, picked by `$index`

To use the **same data matched differently**, do not parameterize the query — define each behavior as its own central index and select per request with `$index`. One field can join several indexes:

```atscript
@db.table 'users'
@db.mongo.collection
@db.mongo.search.static 'lucene.english', 0, 'users_exact'    // word match, no fuzzy
@db.mongo.search.static 'lucene.english', 1, 'users_prefix'   // typeahead + fuzzy
export interface User {
    @meta.id
    _id: mongo.objectId

    @db.mongo.search.text 'lucene.english', 'users_exact'
    @db.mongo.search.autocomplete 'users_prefix'
    username: string
}
```

`GET /query?$search=art` → first-declared index (`users_exact`, word match). `GET /query?$search=art&$index=users_prefix` → the typeahead variant. Same field, two locked behaviors, no query-time modes.

### Physical index name (raw-driver interop)

The logical name in `@db.mongo.search.static '…', fuzzy, 'users_exact'` is provisioned on Atlas as the physical index `atscript__search_text__users_exact`. Code running its own `$search` aggregation with the raw `mongodb` driver **must** pass the physical name — `$search` with the logical name silently returns zero documents. Import the helper instead of hardcoding: `mongoIndexKey('search_text', 'users_exact')` (and `INDEX_PREFIX`) are exported from `@atscript/db-mongo`. Full scheme in [adapters-mongo.md](adapters-mongo.md#managed-index-prefix--physical-index-names).

## Generic core annotations

These have no `@db.mongo.*` variant:

| Need                    | Use                                                        |
| ----------------------- | ---------------------------------------------------------- |
| Index creation          | explicit `syncIndexes()` / `syncSchema()` calls            |
| Vector search           | `@db.search.vector` (see [annotations.md](annotations.md)) |
| Vector pre-filter field | `@db.search.filter`                                        |
| Patch strategy          | `@db.patch.strategy` (see [patch.md](patch.md))            |
| Unique array items      | `@expect.array.uniqueItems` (from `@atscript/typescript`)  |
| Text index              | `@db.index.fulltext 'name', weight` (per-field weight)     |
| Plain / unique index    | `@db.index.plain` / `@db.index.unique`                     |

## Primitives added by the plugin

| Primitive        | Type constraint                          |
| ---------------- | ---------------------------------------- |
| `mongo.objectId` | `string` matching `/^[a-fA-F0-9]{24}$/`. |

The adapter maps hex strings ↔ native `ObjectId` automatically for all top-level `mongo.objectId` columns — filters, writes, and reads (see [adapters-mongo.md](./adapters-mongo.md) for the full contract). Application code always deals in hex strings.

For vector fields, use the core `db.vector` primitive (registered by `dbPlugin()`) together with `@db.search.vector`. There is no `mongo.vector`.

## Divergence from SQL annotations

- `@db.column` renames TOP-LEVEL document keys only (still costs the key-remapping perf price); on a nested field it — and `@db.column.renamed` — is ignored, the field stays at its logical path. See [adapters-mongo.md](./adapters-mongo.md) § Known limits.
- `@db.rel.onDelete` / `@db.rel.onUpdate` have no native enforcement; the generic layer emulates cascades (see [relations.md](relations.md)).
- `@db.mongo.search.text` / `.autocomplete` need a field whose DECLARED TYPE holds only strings (compile error otherwise — also for an `annotate`-block entry): `string` / string primitives (`string.email`), string literals, `| null`, optional, arrays of those (a string field inside a nested object or an array of objects too). Refused: number, decimal, boolean, object, `unknown`, `mongo.objectId` (anywhere), a union / tuple with a non-string member. Message: `<ann> on "<field>" needs a field whose declared type holds only strings (a string, string literals, or an array of them), and this field holds <a number…>; <fix>`. Fix: integer (`number.int`, `@expect.int`, `@db.default.increment`) → list it in `@db.index.fulltext` (exact-number match); else annotate a string field.
- `@db.index.fulltext` maps to a classic `text` index (string members only; an index-backed integer member is matched by exact number next to `$text`, and in Atlas by an `equals` clause with a `number` mapping; with `@db.column.searchable 'prefix'` by prefix ranges — `$gte`/`$lte`, Atlas `range`); for Atlas Search prefer `@db.mongo.search.static` + `@db.mongo.search.text`.
- Native FK constraints are not supported (`supportsNativeForeignKeys(): false`) → FK validation + cascades run in the application integrity strategy.
- MongoDB is the one adapter where `supportsNestedObjects(): true` (override at `packages/db-mongo/src/lib/mongo-adapter.ts`) — nested objects are stored as-is, and patches become aggregation pipelines.

## Example

```atscript
// requires the @atscript/db-mongo plugin in atscript.config

@db.table 'products'
@db.mongo.collection
@db.mongo.search.static 'lucene.english', 1, 'main_search'
export interface Product {
    @meta.id
    _id: mongo.objectId

    @db.mongo.search.text 'lucene.english', 'main_search'
    name: string

    @db.search.vector 1536, 'cosine', 'vec_idx'
    embedding: db.vector

    @db.search.filter 'vec_idx'
    category: string
}
```
