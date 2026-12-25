---
description: "Text search with your own language rules on PostgreSQL, what makes ranking slow, and setting up pgvector and PostGIS."
---

# Full-Text and Vector Search on PostgreSQL

[Text search](/search/) works on PostgreSQL without any setting. Sync creates a GIN index for each search index. Without `@db.index.fulltext.language` the language is English, so `cup` finds "cups".

## Your own rules for a language {#text-search-configs}

PostgreSQL has rules for [each language](/search/languages) of the annotation. You can replace them by a text search configuration of your own. For example, the rules for French do not find "Théière" when the user types `theiere`. A copy that removes the accents does. Create it once in the database, before the sync:

```sql
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE TEXT SEARCH CONFIGURATION french_plain (COPY = french);
ALTER TEXT SEARCH CONFIGURATION french_plain
  ALTER MAPPING FOR word, hword, hword_part WITH unaccent, french_stem;
```

Then name it in the options:

```ts
import { createAdapter } from "@atscript/db-postgres";

const db = createAdapter("postgresql://user:password@localhost:5432/shop", {
  textSearchConfigs: { french: "french_plain" },
});
```

- It is used for every index of this language, and for every search in it. An index **without** a language uses the entry `english`.
- The name has lowercase letters, digits and `_`, and no schema in front. PostgreSQL finds it by the `search_path` of the connection.
- If the configuration does not exist, the sync fails, and so does the search.
- A change of the option builds the indexes again at the next sync. Use the same options for [`asc db sync`](/sync/configuration) and in your app.
- With your own driver it is an option of the adapter, `new PostgresAdapter(driver, { textSearchConfigs })`.

## Broad searches are slow because of the ranking {#ranking}

The index finds the matches fast. To put the best ones first, PostgreSQL then reads the text of **every** match, also with a small `$limit`. For a word that is in a large part of the table this takes long. Three ways out:

- a filter that leaves fewer rows,
- your own `$sort`,
- [`$rank: false`](/search/ranking#unranked), if the order does not matter.

[Snippets](/search/snippets) are made only for the rows that you get.

## Vector search with pgvector {#vector-search}

[Vector search](/search/vector-search) needs the extension [`pgvector`](https://github.com/pgvector/pgvector#installation) on the server. Most hosted databases have it, you only [create it](./postgresql#extensions) if your user may not. Each `@db.search.vector` field becomes a `vector` column with an HNSW index.

- **No index above 2,000 numbers per vector.** pgvector cannot build one, so sync leaves it out with a warning, and every search reads all rows. Many embedding models can make shorter vectors: choose that in the call of the model.
- **The length cannot change while there are vectors.** The sync fails with `expected 1024 dimensions, not 1536`. Make the field optional, set it to `null` in all rows, sync, and store the vectors of the new model.
- **A different metric** builds the index again. The vectors stay.
- **The search is approximate**, as always with such an index: it can miss a near row.
- **Without the extension**, vectors are stored as `JSONB`. `vectorSearch()` throws `Vector search requires the pgvector extension`. After you have installed it, the next sync turns the column into a `vector`, and the values stay.

## Geo search with PostGIS {#geo-search}

[Geo search](/search/geo-search) needs [PostGIS](https://postgis.net). It behaves the same: without it, points are stored as `JSONB`, the search throws `GEO_NOT_SUPPORTED`, and a sync after the installation converts them.

## Next steps

- [What a Search Term Can Contain](/search/terms)
- [Order of Search Results](/search/ranking)
- [PostgreSQL](./postgresql#extensions): rights for extensions
