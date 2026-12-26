---
description: "Find rows by meaning: store embedding vectors, search for the nearest ones, set a lowest score, filter, and search over HTTP."
---

# Vector Search

A vector search finds rows that **mean** something similar, also when they share no word. An embedding model, for example from OpenAI or one that runs on your server, turns each text into a list of numbers. Texts with a similar meaning get similar lists. You store the list with the row, and the database finds the nearest ones.

```atscript
// src/shop.as
@db.table 'products'
export interface Product {
    @meta.id
    id: number

    name: string

    @db.search.filter 'embedding'
    category: string

    @db.search.vector 1536
    embedding?: db.vector
}
```

`1536` is the length of the vectors that your model makes. `db.vector` is a list of numbers.

You make the vectors yourself, when you write and when you search. Here `embed()` is your function that calls the model:

```ts
import { embed } from "./embed.js"; // (text: string) => Promise<number[]>

await products.insertOne({
  id: 1,
  name: "Green tea",
  category: "tea",
  embedding: await embed("Green tea, loose leaves from Japan"),
});

const near = await products.vectorSearch(await embed("something hot to drink"), {
  filter: { category: "tea" },
  controls: { $select: ["name"], $limit: 10 },
});
// [{ name: "Green tea", $score: 0.87 }, …], the score depends on your model
```

The nearest rows come first, 20 of them if you give no `$limit`. A row without a vector is never found.

::: warning It needs support in the database
| Database      | Needs                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PostgreSQL    | the extension `pgvector`. Sync installs it if it may. Vectors of more than 2,000 numbers get no index: a search reads every row, and sync warns                                                              |
| SQLite        | the package [`sqlite-vec`](https://github.com/asg017/sqlite-vec) and `createAdapter("./shop.db", { vector: true })`                                                                                          |
| SQL Server    | SQL Server 2025 or Azure SQL, vectors of up to 1,998 numbers. A search reads every row, [without an index](/adapters/mssql-search#vector-search). On SQL Server 2022 `vectorSearch()` throws `NOT_SUPPORTED` |
| MongoDB       | MongoDB Atlas. [The number of search indexes](https://www.mongodb.com/docs/vector-search/deployment/compatibility-limitations/) depends on your plan                                                         |
| MySQL, memory | not possible: `vectorSearch()` throws `NOT_SUPPORTED`. The vectors can be stored                                                                                                                             |
:::

## The score {#result-fields}

Each row has a `$score`: the higher, the nearer. It is the same scale on every database:

| Metric               | `$score`                    | From … to                                     |
| -------------------- | --------------------------- | --------------------------------------------- |
| `'cosine'` (default) | (1 + cosine similarity) / 2 | 1 same direction, 0.5 unrelated, 0 opposite   |
| `'euclidean'`        | 1 / (1 + distance)          | 1 same point, towards 0 with growing distance |
| `'dotProduct'`       | (1 + dot product) / 2       | 1 to 0 for vectors of length 1                |

The metric is the second argument, `@db.search.vector 1536, 'euclidean'`. Take the one that the maker of your model recommends. Use `'dotProduct'` only with vectors of length 1. SQLite treats it like `'cosine'`, which is the same for such vectors.

`$score` is always there, whatever you select, and cannot be named in `$select`.

## Leave out what is too far away {#threshold}

A vector search always finds something, however far away. Set a lowest score, in the model or in the query:

```atscript
@db.search.vector 1536
@db.search.vector.threshold 0.7
embedding: db.vector
```

```ts
await products.vectorSearch(vector, { controls: { $threshold: 0.8, $limit: 10 } });
```

- The query wins over the model. `$threshold: 0` switches it off.
- Good values depend on the model. Look at the scores of some searches first.
- Do not filter the rows by `$score` afterwards: the page would get too short.

## Filter {#pre-filtering}

A filter can apply at two moments. **Before** the search, you get the nearest rows among those that match. **After** it, the nearest rows are found first and the others are removed, so you can get fewer than `$limit`, or none.

| Database   | Before the search                                                                                        | After                                    |
| ---------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| PostgreSQL | all conditions, with [pgvector](https://github.com/pgvector/pgvector#iterative-index-scans) 1.0 or newer |                                          |
| MongoDB    | [simple conditions](/adapters/mongodb-atlas-search#vectors) on fields with `@db.search.filter`           | all others                               |
| SQLite     | `=` on a text, `long` or `boolean` field with `@db.search.filter`, without `@db.column.collate 'nocase'` | all others, among the 4,096 nearest rows |
| SQL Server | all conditions                                                                                           |                                          |

With an older pgvector, a filter on a large table can also leave fewer rows, unless you switch on `hnsw.iterative_scan` there.

So mark the fields that you filter by, and name the vector index: `@db.search.filter 'embedding'`. A field can have several of these annotations. If the page is too short, raise `$limit`.

## Count and page

```ts
const { data, count } = await products.vectorSearchWithCount(vector, {
  controls: { $limit: 10 },
});
```

`count` is the number of all rows that match, not only of this page. Two databases have a limit:

- **SQLite** looks at no more than 4,096 rows. `count` is never higher, and `$skip` and `$limit` together may not be more.
- **MongoDB** counts only the rows that the search looked at, about as many as `$limit`. Do not build page numbers from it. Ask for a larger `$limit` instead.

The order is always the nearest first. `$rank: false` is refused. `$sort` works on MongoDB only and is ignored on the others.

## Several vectors {#several-indexes}

A third argument gives the index a name. Without it, the index is called like the field:

```atscript
// src/media.as
@db.table 'pictures'
export interface Picture {
    @meta.id
    id: number

    @db.search.vector 1536, 'cosine', 'text'
    textVector: db.vector

    @db.search.vector 512, 'cosine', 'image'
    imageVector: db.vector
}
```

```ts
await pictures.vectorSearch("image", imageVector, { controls: { $limit: 5 } });
```

Use the name of the **index**, `"image"`, not of the field. Without a name, the first index is searched.

## Over HTTP {#http}

The browser sends a text, and your controller makes the vector. Override `computeEmbedding`:

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { Product } from "./shop.as.js";
import { embed } from "./embed.js";

@TableController(Product)
export class ProductsController extends AsDbController<typeof Product> {
  protected override computeEmbedding(text: string, index?: string) {
    return embed(text);
  }
}
```

```bash
curl "http://localhost:3000/products/query?\$search=hot+drink&\$vector=embedding&\$threshold=0.8&\$limit=10"
```

- `$vector` names the index, and `computeEmbedding` gets this name as `index`. An empty `$vector` means the first index.
- **`$vector` without `$search` is ignored**, and you get all rows.
- Without `computeEmbedding` the answer is a `501`.
- Every such request calls your model, which costs time and money. Limit who may do it.

## When it goes wrong

- **A vector of another length** than in the model is refused, when you write and when you search. An empty list is refused too: if you compute the vector after the row is stored, make the field optional. Keep one model for all rows. If you change the model, make all vectors again.
- `Vector index "x" not found`: you used the name of the field instead of the index.
- A vector is a normal field: a read without `$select` returns all its numbers. Leave it out with `$select: { embedding: 0 }`.
- Vectors read from SQLite are slightly rounded, `0.8999999761581421` for `0.9`. SQL Server keeps [about 7 significant digits](/adapters/mssql-search#vector-search).

`products.isVectorSearchable()` says whether the table can be searched, for example to hide a search box.

## Next steps

- [Text Search](./): find by words
- [Client](/http/client): vector search in the browser
- [SQLite](/adapters/sqlite-search#vector-search) and [PostgreSQL](/adapters/postgresql-search#vector-search): how to set up the extension
