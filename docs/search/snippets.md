---
outline: deep
---

# Search Snippets

<!--@include: ../_experimental-warning.md-->

A [text search](./) returns the matching rows in relevance order, but not where in a long text the match is. `$snippet` asks the database for a short excerpt of one text field around the words the search matched, with those words marked: the line a result list shows under each title.

```typescript
const rows = await articles.search("cough", {
  filter: {},
  controls: { $snippet: "body", $select: ["id", "title"], $limit: 20 },
});

rows[0].$snippet;
// [
//   { text: "…a persistent " },
//   { text: "cough", hit: true },
//   { text: " can last for weeks…" },
// ]
```

Over HTTP:

```
GET /articles/query?$search=cough&$snippet=body&$select=id,title
GET /articles/pages?$search=cough&$snippet=body:32&$page=1&$size=20
```

## The control

`$snippet` is one string, the same in code, in the URL and in the [db-client](/http/client):

| Form          | Meaning                                                |
| ------------- | ------------------------------------------------------ |
| `"body"`      | the excerpt of `body`, 20 words                        |
| `"body:32"`   | the excerpt of `body`, 32 words (a whole number, 1–64) |
| `"meta.lead"` | a nested field, by its dotted path                     |

The field must be a **text member of the fulltext index the search uses**: the one `$index` names, or the default one (see [Targeting a Specific Index](./#target-an-index)). A field of another index, an [integer member](./#integer-fields), an `@db.encrypted` field or a field of no index is refused. To get an excerpt of a field of another index, search that index with `$index`.

`$snippet` applies to the rows of a text search: `search()`, `searchWithCount()`, and `/query` / `/pages` with `$search`.

## The result: parts

Each returned row carries `$snippet`, an array of parts (`TDbSnippetPart`, exported by `@atscript/db` and `@atscript/db-client`): `{ text }` for plain text, `{ text, hit: true }` for a matched word.

| #   | Rule                                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The **database** decides what a hit is: its tokenizer, stemming and language. On a `russian` index on PostgreSQL, a search for `простуда` marks `простуды`. A term with [`\|` alternatives](./#alternatives) marks the alternatives the row matched: the highlighter reads the same grouped query as the match. |
| 2   | The excerpt is a stretch of `size` words around the hits: the one that holds the most of them, with some text on each side. SQLite prefers a stretch that starts at a sentence, so its choice can differ from the other engines'. A text of `size` words or fewer is returned whole.                            |
| 3   | The parts hold the stored text as is, markup included, with nothing added but the `…` of rule 4. Render them as text.                                                                                                                                                                                           |
| 4   | An excerpt cut from the text **begins** with a plain part starting with `…` (a part of its own, `{ text: "…" }`, when the excerpt starts at a hit) and **ends** with a plain part ending with `…`. Sentence punctuation at the cut gives way to the `…`.                                                        |
| 5   | An excerpt that is the whole text has no `…`; whitespace at its ends is dropped.                                                                                                                                                                                                                                |
| 6   | `[]` when the field holds no match: it is empty or `null`, or the row matched through another field of the index, or by an integer member (its exact number or a prefix range).                                                                                                                                 |
| 7   | Only the returned rows (after `$skip` / `$limit`) get an excerpt.                                                                                                                                                                                                                                               |

## Rendering the parts

In Vue, text interpolation escapes the text, and `<mark>` highlights the hits:

```vue
<template>
  <p class="excerpt">
    <template v-for="(part, i) in row.$snippet" :key="i">
      <mark v-if="part.hit">{{ part.text }}</mark>
      <template v-else>{{ part.text }}</template>
    </template>
  </p>
</template>
```

## Engines

| Engine                                                                                                                   | Highlighter                                                                         | Size                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [SQLite](/adapters/sqlite#fulltext-search-fts5)                                                                          | FTS5 `snippet()`                                                                    | `size` tokens of the index's tokenizer: words, or one per character for `trigram` |
| [PostgreSQL](/adapters/postgresql#gin-fulltext-search)                                                                   | `ts_headline` with the index's text search configuration and the search's own query | `size` words                                                                      |
| [MongoDB Atlas Search](/adapters/mongodb#atlas-snippets)                                                                 | Atlas Search `highlight`: the best-scoring passage, about a sentence                | up to `size` words of that passage                                                |
| [MySQL](/adapters/mysql#fulltext-indexes)                                                                                | none: refused (`NOT_SUPPORTED`)                                                     |                                                                                   |
| [MongoDB classic text index](/adapters/mongodb#text-search) (`@db.index.fulltext`)                                       | none: refused (`NOT_SUPPORTED`)                                                     |                                                                                   |
| [Memory](/adapters/memory), the [`@db.column.searchable` fallback](/http/advanced#search-fallback), value-help endpoints | none: refused (`NOT_SUPPORTED`)                                                     |                                                                                   |

SQLite and PostgreSQL compute excerpts for the returned rows only. MongoDB Atlas highlights in its search stage, so a filter (a server-side scope included), a `$sort`, `$rank: false` or a `$skip` make it highlight more documents than it returns (see [Atlas snippets](/adapters/mongodb#atlas-snippets)).

## Refusals

| Request                                                                                         | Error                                                                                  |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| A read that is not a text search: no `$search`, `findMany()`, `count()`, a vector or geo search | `INVALID_QUERY`, path `$snippet`                                                       |
| With `$groupBy`, an aggregate `$select` or `$count`                                             | `INVALID_QUERY` (an aggregate `/query` answers `Unknown aggregate control "$snippet"`) |
| A value that is not `"field"` / `"field:size"`, or a size outside 1–64                          | `INVALID_QUERY`, path `$snippet`                                                       |
| A field that is not a text member of the index searched                                         | `INVALID_QUERY`, path `$snippet`                                                       |
| A field the table does not have, or that the caller cannot see                                  | `UNKNOWN_FIELD`: the same answer for both                                              |
| A `@db.writeOnly` field (HTTP)                                                                  | `FIELD_WRITE_ONLY`, `{ field, op: "snippet" }`                                         |
| An engine without a highlighter (see [Engines](#engines))                                       | `NOT_SUPPORTED`, path `$snippet`                                                       |
| `/one`, `/geo`, a `$with` relation's controls                                                   | 400: not a control of those reads                                                      |

## Field visibility over HTTP {#visibility}

An excerpt is text of the field, so the HTTP controllers serve one only for a field the caller could `$select`:

- A field [`hasField`](/http/customization#hasfield) hides answers exactly like a field that does not exist (`UNKNOWN_FIELD`).
- [`transformProjection`](/http/customization#transformprojection) runs once more with `$select=<the field>`; when its result drops the field, the request answers the same `UNKNOWN_FIELD`. Field rules a permission layer applies through either hook therefore hold for excerpts.
- A `@db.writeOnly` field is refused (`FIELD_WRITE_ONLY`).

`/meta` lists `snippet` in `crud.query` and `crud.pages` only while a text index the caller can see returns excerpts. It is left out on MySQL, on a MongoDB classic text index, on the memory adapter, on a table searched only through the `@db.column.searchable` fallback, on a table without a text index, and when every such index reads a field the caller cannot see.

## TypeScript

- `search()` / `searchWithCount()` type the rows of a query whose controls hold a literal `$snippet` with `$snippet: TDbSnippetPart[]`. On the server, `$snippet` takes any string; the field is checked when the search runs.
- The db-client's `query()` / `pages()` type it too, and check the field — see [HTTP Client](/http/client#query).

## DOs and DON'Ts

- **Do** leave a long field out of `$select` and ask for its `$snippet`: the excerpt does not need the field in the response.
- **Do** search the index that holds the field (`$index`) when the table has several.
- **Don't** render the parts with `v-html` / `innerHTML` (a stored `<script>` would run); interpolate `text`.
- **Don't** expect an excerpt on a row matched through another field or by an integer member: it is `[]`, so show your own fallback text there.
- **Don't** build excerpts in JavaScript on the engines without a highlighter: they would mark the words as typed, not the words the engine matched (stems, other forms).

## Next Steps

- [Text Search](./): fulltext indexes, ranking, languages
- [HTTP: Relations & Search in URLs](/http/advanced#text-search): the `$search` URL controls
- [HTTP Client](/http/client): typed reads from the browser
