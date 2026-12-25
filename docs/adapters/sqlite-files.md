---
description: "Copy a SQLite database while your app is running, and ship a prepared read-only database file next to the database of your app."
---

# Copy a Database, Ship a Read-Only File

A SQLite database is a file, so you can copy it, and you can deliver one with your app.

## Copy a running database {#copy}

`VACUUM INTO` writes a complete copy, also while others read and write. Do this before a [sync](/sync/) that rebuilds tables or runs [data steps](/sync/data-steps):

```ts
import { BetterSqlite3Driver } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db");
driver.exec("VACUUM INTO './backup.db'");
driver.close();
```

The target must not exist yet, otherwise you get `output file already exists`. So put the time into the name.

## Ship a read-only file {#read-only-files}

Some data comes with your app and changes only with a release, such as a product catalog or a reference book with a text search. Build it as a database of its own, and open it next to the one of your app. [`@db.space`](/sync/model-manifest#multi-database-apps-db-space) keeps its tables apart:

```atscript
// src/catalog.as
@db.table 'articles'
@db.space 'catalog'
@db.index.fulltext.language 'english'
export interface Article {
    @meta.id
    id: number

    @db.index.fulltext 'text'
    title: string

    @db.index.fulltext 'text'
    body: string
}
```

A script builds the file, once per release:

```ts
// scripts/build-catalog.ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { Article } from "./catalog.as.js";

const db = createAdapter("./catalog.db", { ftsPrefix: [2, 3] });
await syncSchema(db, [Article]);
await db.getTable(Article).insertMany([
  { id: 1, title: "Green tea", body: "Steeping times for green tea" },
  { id: 2, title: "Teapots", body: "Cast iron or porcelain" },
]);
await db.close();
```

Your app opens it for reading only:

```ts
// src/catalog-db.ts
import { createAdapter } from "@atscript/db-sqlite";
import { Article } from "./catalog.as.js";

export const catalog = createAdapter("./catalog.db", {
  readonly: true,
  fileMustExist: true,
  ftsPrefix: [2, 3],
});

const found = await catalog
  .getTable(Article)
  .search("steep*", { controls: { $select: ["title"] } });
// [{ title: "Green tea" }]
```

- **Use the same models and the same `ftsTokenizers` and `ftsPrefix`** in both places.
- **Do not sync the read-only database.** A sync writes notes of its own, so it fails as soon as something has changed.
- A write fails with the error of SQLite, `attempt to write a readonly database`.
- For new data, ship a new file and open it again.
- Let Atscript DB create the file. A text index that you made by hand is not supported.
- In the REST API, register the second space under its name, `provideDbSpace(catalog, "catalog")`: [Several databases](/http/setup#several-spaces).

## Next steps

- [Generated List of Models](/sync/model-manifest): one list per space
- [Full-Text and Vector Search on SQLite](./sqlite-search)
