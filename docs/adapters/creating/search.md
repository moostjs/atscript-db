---
description: "Add text search, vector search and geo search to your adapter: how to list the indexes, read a search term, rank the rows, and return scores and distances."
---

# Search

An adapter can offer three kinds of search. Each is optional. Until you add it, the table refuses the call, and over HTTP `$search` uses the [search without an index](/search/fallback).

| Kind                                    | Say that you have it   | Methods                                 |
| --------------------------------------- | ---------------------- | --------------------------------------- |
| [text](/search/)                        | `getSearchIndexes()`   | `search`, `searchWithCount`             |
| [vectors](/search/vector-search)        | `isVectorSearchable()` | `vectorSearch`, `vectorSearchWithCount` |
| [places on the map](/search/geo-search) | `isGeoSearchable()`    | `geoSearch`, `geoSearchWithCount`       |

All of them get a `query` with `filter` and `controls`, as `findMany` does. The methods with a count return `{ data, count }`, where `count` ignores `$skip` and `$limit`.

## Text search {#text}

This adapter searches rows in memory. It extends the [first adapter](./first-adapter):

```ts
// src/search-adapter.ts
import { defaultFulltextIndex, resolveFulltextIndex, searchIndexNotFound } from "@atscript/db";
import { searchTermGroups, searchTermPhrase, splitFulltextFields } from "@atscript/db";
import type { DbQuery, TSearchIndexInfo } from "@atscript/db";
import { MapAdapter } from "./map-adapter.ts";

export class SearchAdapter extends MapAdapter {
  private get textIndexes() {
    return [...this._table.indexes.values()].filter((index) => index.type === "fulltext");
  }

  override getSearchIndexes(): TSearchIndexInfo[] {
    const first = defaultFulltextIndex(this.textIndexes);
    return this.textIndexes.map((index) => ({
      name: index.name,
      type: "text",
      fields: this._indexLogicalPaths(index),
      isDefault: index === first,
    }));
  }
```

```ts
  private found(text: string, query: DbQuery, name?: string) {
    const all = this.textIndexes;
    const index = name ? resolveFulltextIndex(all, name) : defaultFulltextIndex(all);
    if (!index) throw searchIndexNotFound(name);
    const fields = splitFulltextFields(index).text;
    const groups = searchTermGroups(text.toLowerCase());
    const rows = this.match(query.filter).map((row) => {
      const words = fields.map((field) => String(row[field.name] ?? "").toLowerCase()).join(" ");
      const hits = groups.filter((group) =>
        group.some((part) => words.includes(searchTermPhrase(part) ?? part)),
      ).length;
      return { row, hits };
    });
    const needed = index.match === "any" ? 1 : Math.max(1, groups.length);
    return rows.filter(({ hits }) => hits >= needed).sort((a, b) => b.hits - a.hits);
  }

  override async searchWithCount(text: string, query: DbQuery, name?: string) {
    const rows = this.found(text, query, name).map(({ row }) => row);
    return { data: this.page(rows, query.controls), count: rows.length };
  }

  override async search(text: string, query: DbQuery, name?: string) {
    return (await this.searchWithCount(text, query, name)).data;
  }
}
```

`page` sorts, cuts and selects, as in `findMany`. A search for `tea black|green` then finds the rows with "tea" and one of the two colours.

### The indexes {#indexes}

`getSearchIndexes()` tells the table, the REST API and a user interface what can be searched.

- **`name`** is the name in the model. `$index` uses it.
- **`fields`** are the fields of the model. `_indexLogicalPaths(index)` translates them from the columns. The REST API uses them to hide an index over [hidden fields](/http/field-access). If you cannot know them, leave `fields` out, which means "all".
- **`isDefault`** is `true` for the index that answers without `$index`. At most one of each type.
- **List a vector index with `type: "vector"`.** Without it, it counts as a text index, and your adapter gets text searches that it cannot do.

### The term {#term}

- **`searchTermGroups(text)`** splits the [term](/search/terms): `tea black|green` becomes `[["tea"], ["black", "green"]]`. In a group, one part is enough. Between groups, `index.match` decides: `"all"`, `"any"`, or `undefined` for what your database does by itself.
- **`searchTermPhrase(part)`** returns the text of a `"quoted phrase"`, or `undefined` for a word.
- **If your database cannot do alternatives**, throw `NOT_SUPPORTED`. If it searches for any of the words anyway, `searchTermFlat(text)` is enough.
- **`index.language`** is the [language](/search/languages). If you cannot follow it, log a warning when you create the index.

### Numbers {#numbers}

A text index can contain [whole numbers](/search/numbers): fields with `integer: true`. Do not put them into the index of your database. Instead, `searchTermIntegerRanges(text, field.prefix)` returns the ranges to look for, such as `[{ min: 42, max: 42 }]`. A row with such a number is found too, also if its text does not match.

In SQL, `integerSearchArms` writes the conditions. Join them with `OR` to the one for the text, everywhere: in `search`, in the count and in [`aggregate`](./aggregates#own-code). An index with numbers only finds nothing for a word.

### The order {#order}

- `$sort` wins if it is given.
- Without it, the best rows come first: rows found by a number, then by the rank of your database, then by primary key. In SQL, `searchRankOrder` writes this. Give it to `buildSelect` as `defaultOrder`.
- With [`$rank: false`](/search/ranking#unranked), do not compute a rank. Sort by the primary key.

### Snippets {#snippets}

If your database can mark the hits in a text, return `true` from `supportsSearchSnippets(indexName)`. Then `controls.$snippet` can be `{ field, size }`, a column and a number of words. Set `$snippet` in each row to the text, with `SNIPPET_HIT_START` before a hit, `SNIPPET_HIT_END` after it, and `SNIPPET_CUT` where text was left out. The table makes the [parts](/search/snippets) for the user. If your database marks only the whole text, `clipSnippet(text, size)` cuts it.

## Vector search {#vector}

`vectorSearch(vector, query, indexName)` returns the nearest rows first. Each has a `$score`, and it must be on the [same scale](/search/vector-search#result-fields) as everywhere:

| Metric         | `$score`                      |
| -------------- | ----------------------------- |
| `"cosine"`     | `(1 + cosine similarity) / 2` |
| `"euclidean"`  | `1 / (1 + distance)`          |
| `"dotProduct"` | `(1 + dot product) / 2`       |

- **The lowest score** is `controls.$threshold`, or `@db.search.vector.threshold` in the model. Leave out rows below it.
- **Leave out rows without a vector**, and add no other field than `$score`. It is there whatever `$select` says.
- **The metric and the size** are in the annotation: read `db.search.vector` in [`onFieldScanned`](./values#own-annotations).

In SQL you write only the distance. `t` is the table:

```ts
  override async vectorSearch(vector: number[], { filter, controls }: DbQuery) {
    const where = sql.buildWhere(dialect, filter, { qualifier: '"t"' });
    const distance = { sql: `shop_cosine(t."embedding", ?)`, params: [JSON.stringify(vector)] };
    const source = sql.vectorDistanceSource(dialect, this.table, where, distance);
    const threshold = Number(controls.$threshold ?? 0);
    const select = sql.buildVectorSearchSelect(dialect, source, {
      select: controls.$select,
      limit: Number(controls.$limit ?? 20),
      skip: Number(controls.$skip ?? 0),
      maxDistance: sql.vectorMaxDistance("cosine", threshold),
    });
    return this.all(select).map((row) => sql.addVectorScore(row, "cosine"));
  }
```

These functions expect `1 - cosine similarity`, the length of the straight line, or the negative dot product. `buildVectorSearchCount` counts.

## Geo search {#geo}

`geoSearch([lng, lat], query, indexName)` returns rows with `$distance` in **metres**, the nearest first. `$maxDistance` and `$minDistance` in `query.controls` limit it. Leave out rows without a place.

```ts
  override async geoSearch(point: [number, number], { filter, controls }: DbQuery, name?: string) {
    const column = quote(this._resolveGeoColumn(name));
    const where = sql.buildWhere(dialect, filter, { qualifier: '"t"' });
    const distance = { sql: `shop_distance(t.${column}, ?, ?)`, params: [...point] };
    const window = sql.geoWindowFromControls({ ...controls });
    const page = { ...controls, $limit: Number(controls.$limit ?? 20), $skip: Number(controls.$skip ?? 0) };
    const keys = this._table.primaryKeys.map((key) => this._table.physicalPath(key));
    return this.all(
      sql.buildGeoSearchSelect(dialect, this.table, where, distance, window, page, keys),
    ).map(sql.renameGeoDistance);
  }
```

- `_resolveGeoColumn(name)` finds the column, or throws `GEO_INDEX_MISSING`.
- A place arrives as a list, `[lng, lat]`, or as JSON text if you do not store lists. If your database has a type for it, convert it in [`formatValue`](./values#format-value) with `field.isGeoPoint`. `normalizeGeoPointValue(value)` reads both forms.
- `isGeoSearchable()` also allows the filter [`$geoWithin`](/search/geo-search#geo-within). Write it in the dialect as `geoWithin(column, { center, radius })`, or as an operator in [your visitor](./filters#visitor).

## Next steps

- [Indexes and Foreign Keys](./sync-indexes): create the index
- [Text Search](/search/), as the user sees it
- [`SqlDialect` Reference](./sql-dialect#helpers)
