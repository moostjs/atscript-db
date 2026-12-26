---
description: "Return a short part of a long text around the words that a search found, with the words marked, and show it safely."
---

# Search Snippets

A list of search results often shows a line of the text with the found words marked. `$snippet` asks the database for this part of a field:

```ts
const rows = await products.search("tea", {
  controls: { $snippet: "description:4", $select: ["name"], $limit: 1 },
});
// [
//   {
//     name: "Black tea",
//     $snippet: [{ text: "Strong " }, { text: "tea", hit: true }, { text: " for the…" }],
//   },
// ]
```

`description:4` is the field and the length in words, from 1 to 64. Without a number you get 20 words. The products are those of [Text Search](./).

Over HTTP it is the same:

```bash
curl "http://localhost:3000/products/query?\$search=tea&\$snippet=description:4&\$select=name"
```

Snippets work on SQLite, PostgreSQL and MongoDB Atlas. MySQL, [SQL Server](/adapters/mssql-search#matching), the text index of MongoDB, the memory database and the [search without an index](./fallback) refuse them with `NOT_SUPPORTED`.

## The parts

`$snippet` is a list. `{ text, hit: true }` is a found word, `{ text }` is the text between.

- The database knows what was found. With [a language](./languages#language), a search for `cup` marks "cups".
- **The list is empty when the field has no match**, for example because the word was found in another field or the row was found [by its number](./numbers). Show something else then, such as the beginning of the text.
- `…` stands at the start or at the end where the text goes on. A text that is short enough comes complete and without it.
- The parts contain the stored text as it is, HTML included.
- You need not select the field itself. That saves sending the long text.

The databases choose the part a little differently. SQLite likes to start at a sentence, Atlas takes the best sentence.

## Show it {#show}

::: danger Never insert a part as HTML
The text comes from your users. With `v-html`, `dangerouslySetInnerHTML` or `innerHTML`, a stored `<script>` or `<img onerror>` would run in the browser of others. Insert each part as text:
:::

::: code-group

```vue [Vue]
<template>
  <p>
    <template v-for="(part, i) in row.$snippet" :key="i">
      <mark v-if="part.hit">{{ part.text }}</mark>
      <template v-else>{{ part.text }}</template>
    </template>
  </p>
</template>
```

```tsx [React]
import type { TDbSnippetPart } from "@atscript/db-client";

export function Snippet({ parts }: { parts: TDbSnippetPart[] }) {
  return <p>{parts.map((part, i) => (part.hit ? <mark key={i}>{part.text}</mark> : part.text))}</p>;
}
```

:::

## Rules

The field must be a **text field of the index that is searched**. If the table has several indexes, [name the one](./#target-an-index) that contains the field.

| Request                                                                | Error                                                                      |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `$snippet` without a text search, or with `$groupBy` or `$count`       | `INVALID_QUERY`                                                            |
| a number field, a field of another index, a field in a list of objects | `INVALID_QUERY`: `Field "x" is not a text field of search index "catalog"` |
| a length outside 1 to 64                                               | `INVALID_QUERY`                                                            |
| an unknown field                                                       | `INVALID_QUERY`, over HTTP `UNKNOWN_FIELD`                                 |
| a [write-only](/http/write-only) field, over HTTP                      | `FIELD_WRITE_ONLY`                                                         |
| a database without snippets                                            | `NOT_SUPPORTED`                                                            |

Nested fields are named with dots, `"details.text:30"`.

On Atlas, a filter, `$sort`, `$skip` or `$rank: false` makes the database prepare snippets for more rows than it returns.

## Hidden fields {#visibility}

A snippet shows text of the field. So the REST API returns one only if the user could also select the field: a field hidden by [`hasField` or `transformProjection`](/http/field-access) is answered like a field that does not exist.

[`/meta`](/http/meta) lists `snippet` among the controls only if the user can get one on this table.

## Next steps

- [What a Search Term Can Contain](./terms)
- [Client](/http/client): typed search results in the browser
