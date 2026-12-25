---
description: "Find rows by an article number or another whole number with the normal text search: the exact number, or numbers that begin with the typed digits."
---

# Search by Number

People type article numbers into the same box as words. Add whole-number fields to a [text index](./), and the search finds them too:

```atscript
// src/shop.as
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    @db.index.fulltext 'catalog'
    name: string

    @db.index.fulltext 'catalog'
    description: string

    @db.index.fulltext 'catalog'
    @db.index.unique
    articleNo: number.int

    @db.index.fulltext 'catalog'
    @db.index.plain
    @db.column.searchable 'prefix'
    @expect.min 10000
    @expect.max 39999
    code: number.int
}
```

```ts
await products.search("101", { controls: { $select: ["name", "articleNo"] } });
// [{ name: "Green tea", articleNo: 101 }, { name: "Gift card", articleNo: 300 }]

await products.search("180", { controls: { $select: ["name", "code"] } });
// [{ name: "Green tea", code: 18001 }, { name: "Black tea", code: 18050 }]
```

The first search finds the article 101, and the gift card because its description says "Valid for 101 days". The second one finds the codes that **begin with** 180. Rows found by number come first.

## The whole number {#integer-fields}

A number field matches if the search text is exactly this number. `101` does not find 1012.

| Search text                              | Is a number                                 |
| ---------------------------------------- | ------------------------------------------- |
| `101`, `-12`, also with spaces around it | yes                                         |
| `007`, `+5`, `1.5`, `1e3`, `12 34`       | no, only text                               |
| `invoice 101`, `101\|102`                | no: the text must be nothing but the number |
| a number beyond 2⁵³                      | no                                          |

- **The field needs an index**, so that the search is fast. It must be the primary key, or the first field of an `@db.index.plain` or `@db.index.unique`. Otherwise the compiler refuses it.
- The type is `number.int` or one of its sizes, a `number` with `@expect.int`, or a counted primary key. Numbers with a fraction, decimals and timestamps are refused.
- A number field has no weight.
- On MongoDB the field may be inside a list of objects, `items.refNo`. SQL databases refuse that.

## The first digits {#integer-prefix}

With `@db.column.searchable 'prefix'` the field matches numbers that begin with the search text. That fits a list that gets shorter while the user types.

For `code` above, which goes from 10000 to 39999:

| Search text         | Finds                                                      |
| ------------------- | ---------------------------------------------------------- |
| `180`               | 18000 to 18099                                             |
| `3`                 | 30000 to 39999                                             |
| `18000`             | 18000                                                      |
| `007`, `-18`, `18a` | nothing by number: only digits count, and not a zero first |
| `180000`            | nothing: larger than every code                            |

- **Set `@expect.min` and `@expect.max`** when all numbers have the same length. Then each search is a single range in the index. Without them, one digit means up to 16 ranges.
- Negative numbers are never found by their first digits.
- It works on whole numbers only, and not in lists.
- In a [view](/views/), write `@db.column.searchable 'prefix'` at the field of the view again. The limits come from the table.

The field also works without a text index, but only over HTTP: see [Search Without an Index](./fallback).

## Next steps

- [Search Without an Index](./fallback): find digits anywhere in a number
- [Indexes](/api/indexes)
