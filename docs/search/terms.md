---
description: "Phrases, alternatives, prefixes and exclusion in the text of a search, and what each database makes of them."
---

# What a Search Term Can Contain

You can pass on what the user types: no input causes a syntax error. But some characters have a meaning, and it depends on the database.

| Term             | Meaning                  | SQLite             | PostgreSQL                              | MySQL                                   | SQL Server            | MongoDB                                              |
| ---------------- | ------------------------ | ------------------ | --------------------------------------- | --------------------------------------- | --------------------- | ---------------------------------------------------- |
| `green tea`      | two words                | both               | both                                    | one is enough                           | one is enough         | one is enough                                        |
| `"green tea"`    | the words side by side   | yes                | only with [`match`](./languages#match)  | yes                                     | yes                   | yes                                                  |
| `milk\|coffee`   | one of the two           | yes                | yes                                     | yes                                     | yes                   | yes                                                  |
| `tea*`           | words that begin with it | yes                | no, `*` is ignored                      | with [`match 'all'`](./languages#match) | yes                   | no, `*` is ignored                                   |
| `tea -green`     | not with this word       | no, `-` is ignored | with [`match 'all'`](./languages#match) | no, `-` is ignored                      | no, `-` is plain text | yes, but not with [`match 'all'`](./languages#match) |
| `milk or coffee` | one of the two           | no, `or` is a word | with [`match 'all'`](./languages#match) | no                                      | no                    | no                                                   |

- Whether two words must both be there is the default of the database. You can [set it in the model](./languages#match).
- Where a sign is ignored, the words are searched as if it were not there. `tea -green` then finds **green tea**.
- **PostgreSQL ignores the quotes too, unless the model has `@db.index.fulltext.match`**, with `'all'` or `'any'`. Without it, `"green tea"` finds every text that has both words, wherever they stand.
- Very common words, such as `the`, are not in the index of PostgreSQL, MySQL, [SQL Server](/adapters/mssql-search#stop-words) and MongoDB. A search for only such words finds nothing. SQLite indexes them. MySQL also leaves out words of one or two letters.
- On MongoDB a phrase must be in the text, while other words next to it only help the ranking. A term that only excludes, `-green`, finds nothing there.
- On SQL Server a very long text is refused with `INVALID_QUERY`. About 100 words fit with a [language](./languages#language), about 300 without: see [Limits](/adapters/mssql-search#limits).

MongoDB Atlas has [its own rules](/adapters/mongodb-atlas-search).

## Alternatives with `|` {#alternatives}

`|` works on every database and is the one to use for "or". It joins the words or phrases next to it into a group. One of the group is enough (the products are those of [Text Search](./)):

```ts
await products.search("tea milk|japan", { controls: { $select: ["id"], $sort: { id: 1 } } });
// ids 1 and 2: "tea" together with "milk" or "Japan"
```

Where all words must be there, this means:

| Term                   | Finds texts with                                        |
| ---------------------- | ------------------------------------------------------- |
| `cup\|mug tea`         | `tea`, and one of `cup` and `mug`                       |
| `cup \| mug tea`       | the same, spaces do not matter                          |
| `"tea cup"\|mug blue`  | `blue`, and the phrase `tea cup` or `mug`               |
| `cup\|mug blue\|white` | one of `cup` and `mug`, and one of `blue` and `white`   |
| `"a\|b"`               | the phrase `a\|b`: in quotes `\|` is a normal character |
| `cup\|`                | `cup`: an empty alternative is dropped                  |

- A phrase in a group follows the rules above: on PostgreSQL it needs `match`. On MongoDB it stays required, so `"tea cup"|mug` does not find a text with only `mug`. Use single words there.
- Where one word is enough, `|` has the same effect as a space.
- MongoDB with [`match 'all'`](./languages#match) refuses such a group with `NOT_SUPPORTED`.
- A term with `|` is never a [number](./numbers): `101|102` does not find the article numbers 101 and 102.
- In a URL write `|` or `%7C`. The [search without an index](./fallback) knows no `|`, it looks for the character.

::: tip Find all forms of a word
The database joins forms such as `cup` and `cups` only for [some languages](./languages#language). For the others, list the forms: `tooth*|teeth sensitiv*` finds texts with one of the first two **and** a word that begins with `sensitiv`. All results are ranked together, which two searches could not do.
:::

## Next steps

- [Languages and Matching](./languages)
- [Search by Number](./numbers)
- [Order of Search Results](./ranking)
