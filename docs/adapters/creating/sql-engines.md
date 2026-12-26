---
description: "Use the shared SQL builders with a database that has no LIMIT, no boolean values, or a low limit of parameters."
---

# Other SQL Dialects

You need this page if your database refuses `LIMIT 10`, `SELECT (a = 1)` or `true`. The builders write such SQL by default, because SQLite, PostgreSQL and MySQL take it. Optional members of the [dialect](./sql-adapter) change it, as the SQL Server adapter does.

## An example

This dialect is for a database that writes pages with `OFFSET … FETCH`, and has the numbers `1` and `0` instead of booleans:

```ts
import { parseRegexString, regexToLike, type SqlDialect } from "@atscript/db-sql-tools";

const NO_ORDER = " ORDER BY (SELECT NULL)";
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export const dialect: SqlDialect = {
  quoteIdentifier: quote,
  quoteTable: (name) => name.split(".").map(quote).join("."), // shop.orders
  toValue: (value) => value ?? null,
  toParam: (value) => value ?? null,
  regex(column, value) {
    const pattern = regexToLike(parseRegexString(value).pattern, { brackets: true });
    return { sql: `${column} LIKE ? ESCAPE '\\'`, params: [pattern] };
  },
  createViewPrefix: "CREATE OR REPLACE VIEW",
  unlimitedLimit: "", // required, but not used next to `paging`

  // no LIMIT
  paging(limit, skip, ordered) {
    let sql = `${ordered ? "" : NO_ORDER} OFFSET ? ROWS`;
    const params: unknown[] = [skip ?? 0];
    if (limit !== undefined) {
      sql += " FETCH NEXT ? ROWS ONLY";
      params.push(limit);
    }
    return { sql, params };
  },
  limitOne: " OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY",
  emptyOrderBy: NO_ORDER,

  // no booleans
  booleanLiteral: (value) => (value ? "1" : "0"),
  predicateValue: (predicate) => `CASE WHEN ${predicate} THEN 1 ELSE 0 END`,
  truthy: (column) => `${column} = 1`,

  // every column of a subquery needs a name
  namedDerivedColumns: true,
};
```

The builders are the same as before. Only the text changes:

```ts
buildSelect(dialect, "orders", where, { $sort: { id: 1 }, $limit: 10, $skip: 20 });
```

```sql
SELECT * FROM "orders" WHERE "status" = ? ORDER BY "id" ASC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY
-- params: ["new", 20, 10]
```

Set only the members that you need. The [reference](./sql-dialect#paging) lists them all, each with its default.

## Limits on parameters and rows {#limits}

Some databases take only some thousand values per statement.

- **For inserts**, give both limits to `chunkInsertRows`: `chunkInsertRows(rows, 2000, 1000)` makes statements with at most 2,000 values and 1,000 rows.
- **For long lists in a filter**, write `inList`. It gets the values, and returns SQL of your own, for example with one JSON text as the only parameter. Return `undefined` for a short list, then the builder writes `IN (?, ?)`:

  ```ts
  inList(column, values, negated) {
    if (values.length < 500) return undefined;
    return {
      sql: `${column} ${negated ? "NOT " : ""}IN (SELECT value FROM json_each(?))`,
      params: [JSON.stringify(values)],
    };
  },
  ```

  Several equal comparisons of one field, joined by `$or`, arrive here as one list.

## Generated keys {#output}

Some databases return the generated key from a clause in the middle of the `INSERT`. The last argument of `buildInsert` and `buildInsertMany` is this clause, without a space before it:

```ts
buildInsert(dialect, "customers", { name: "Ada" }, `OUTPUT INSERTED."id"`);
// INSERT INTO "customers" ("name") OUTPUT INSERTED."id" VALUES (?)
```

A clause at the end, such as `RETURNING "id"`, you add to the text yourself.

## Values the driver cannot read {#extra-columns}

If the driver turns an exact number into a JavaScript number, read it as text in a second column. `extraColumns` is the last argument of `buildSelect` and `buildPartitionedSelect`:

```ts
const text = `CAST("total" AS VARCHAR(48)) AS "total_text"`;
buildSelect(dialect, "orders", where, controls, undefined, undefined, text);
// SELECT "id", CAST("total" AS VARCHAR(48)) AS "total_text" FROM "orders" WHERE "status" = ?
```

Then move the value to its real name in the rows. For totals, use the member [`aggregateResult`](./sql-dialect#aggregates).

## Regular expressions with `LIKE` {#regex}

If your database has no regular expressions, `LIKE` can do the simple ones:

| Function                         | What it does                                                                                                                                                                         | Example                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `regexToLike(pattern, options?)` | makes a `LIKE` pattern for `ESCAPE '\'` from `^`, `$`, `.`, `.*` and escaped signs. Anything else, such as `a\|b` or `\d`, throws `INVALID_QUERY`. It does not see flags such as `i` | `"^Te.*x$"` becomes `"Te%x"`                          |
| `tryRegexToLike(…)`              | the same, but returns `undefined` instead of an error                                                                                                                                | for a database that has a function for the other ones |
| `likeEscape(text, options?)`     | escapes `%`, `_` and `\` in plain text                                                                                                                                               | `"50%"` becomes `"50\%"`                              |

With `{ brackets: true }`, `[` is escaped too. You need this if your database reads `[a-c]` in `LIKE` as a class of characters.

## What goes wrong

- **`$limit: 0` reaches `paging`.** Many databases refuse `FETCH NEXT 0 ROWS`. Answer it in your adapter: no rows, and no query.
- **`buildUpdate` and `buildDelete` write `LIMIT` if you pass a limit**, and `writeLimitWhere` always does. For a primary key of two fields it also writes `(a, b) IN (…)`. None of the members changes this. Without `LIMIT`, write the subquery for `updateOne` and `deleteOne` yourself, and leave [`supportsWriteLimit()`](./writes#bounded-writes) at `false`.
- **Two columns with one name.** `buildPartitionedSelect` reads through a subquery, where many databases want different names. So an extra column must not be called like a column of the table.
- **A member adds a parameter.** Only `paging`, `inList`, `regex` and `geoWithin` can return parameters. All others return text, and some of it ends up in `CREATE VIEW`. The text that `predicateValue` gets can contain `?`: keep them, in their order.

## Next steps

- [`SqlDialect` Reference](./sql-dialect)
- [Aggregates](./aggregates)
