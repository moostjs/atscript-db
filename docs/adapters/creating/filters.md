---
description: "Translate filters into the language of your database, say which fields and operators work, and place empty values in a sort."
---

# Filters and Sorting

A [filter](/api/filters) reaches your adapter checked and with the names of the columns. You turn it into the language of your database. With SQL, `buildWhere` does this for you, and with JavaScript rows, `buildMemoryPredicate` from `@atscript/db-memory`. For anything else you write a **visitor**.

## Write a visitor {#visitor}

`walkFilter` goes through the filter and calls your functions, from the inside to the outside. This one makes the filter text for the URL of a service:

```ts
// src/service-filter.ts
import { DbError, walkFilter } from "@atscript/db";
import type { FilterExpr } from "@atscript/db";

const text = (value: unknown) =>
  typeof value === "string" ? `'${value.replaceAll("'", "''")}'` : String(value);

export const serviceFilter = (filter?: FilterExpr): string | undefined =>
  walkFilter<string>(filter, {
    comparison(field, op, value) {
      if (op === "$exists") return `${field} ${value ? "ne" : "eq"} null`;
      if (op === "$in" || op === "$nin") {
        const list = (value as unknown[]).map((item) => `${field} eq ${text(item)}`);
        const any = `(${list.join(" or ") || "false"})`;
        return op === "$in" ? any : `not ${any}`;
      }
      const name = { $eq: "eq", $ne: "ne", $gt: "gt", $gte: "ge", $lt: "lt", $lte: "le" }[
        op as string
      ];
      if (name) return `${field} ${name} ${text(value)}`;
      const message = `This service has no ${op}`;
      throw new DbError("NOT_SUPPORTED", [{ path: field, message }]);
    },
    and: (parts) => parts.join(" and ") || "true",
    or: (parts) => `(${parts.join(" or ") || "false"})`,
    not: (part) => `not (${part})`,
  });
```

```ts
serviceFilter({ status: { $in: ["new", "paid"] }, $or: [{ total: { $gte: 60 } }, { note: null }] });
// (status eq 'new' or status eq 'paid') and (total ge 60 or note eq null)
```

- **An operator that you do not know must throw.** If you leave it out, the query returns too many rows, and a delete removes too many.
- **An empty list has a meaning.** `$or: []` and `$in: []` find nothing, `$and: []` and `$nin: []` find everything.
- **`walkFilter(undefined, …)` returns `undefined`.** It means all rows.
- **Never put a value into the text without escaping it.** Better use parameters.

## What arrives {#what-arrives}

| The user writes                                        | You get                                                                                            |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `{ note: null }`                                       | `$eq` with `null`. A missing value and `null` are the same                                         |
| `{ note: { $exists: true } }`                          | `$exists`: the field has a value. In SQL, `IS NOT NULL`                                            |
| `{ address: null }`                                    | an `$and` with `$exists: false` for each field of the object                                       |
| `{ name: /^tea/i }`                                    | `$regex` with the `RegExp`                                                                         |
| `{ name: { $ne: /^tea/i } }`                           | `$not` around a `$regex`                                                                           |
| `{ name: { $regex: "/^tea/i" } }`                      | `$regex` with this text. `parseRegexString` from `@atscript/db-sql-tools` splits pattern and flags |
| a pattern on an [integer in a search](/search/numbers) | `INTEGER_REGEX_OP`: compare the pattern with the digits of the number                              |
| `{ location: { $geoWithin: … } }`                      | only if [`isGeoSearchable()`](./search#geo) is `true`                                              |
| `{ items: { $some: … } }`                              | `relation()` of the visitor, only if you [allow it](./relations#supports-relation-filters)         |

How `$ne`, `$nin` and `$not` treat an empty field is up to your database. [Tell your users](/api/filters#not-equal).

## Fields without a filter {#can-filter-field}

Two methods say for each column what is possible. The table refuses other queries with `INVALID_QUERY`, and the REST API tells its clients in [`/meta`](/http/):

| Method                  | Default                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| `canFilterField(field)` | not for lists and `@db.json` (`storage: "json"`), not for encrypted fields |
| `canSortField(field)`   | the same, and not for places on the map                                    |

If your database can look into lists and objects, allow it. Encrypted fields stay refused:

```ts
  override canFilterField(field: TDbFieldMeta): boolean {
    return !field.encrypted;
  }
```

Then `{ tags: "vip" }` means "some element is `vip`", as in [Filter by a List Field](/api/list-filters), and `$size` can arrive too.

**`$exists` is always allowed**, also where `canFilterField` says no. Your adapter must answer it for every column except the encrypted ones.

## Fewer operators {#filter-ops}

A service may know only some operators for a field. Return them, or `undefined` for "all":

```ts
import type { ComparisonOp } from "@uniqu/core"; // add this package to your dependencies

  override filterOps(field: TDbFieldMeta): readonly ComparisonOp[] | undefined {
    return field.isPrimaryKey ? undefined : ["$eq", "$in"];
  }
```

```
Cannot filter on "name" — the adapter does not accept $ne on this field (accepted operators: $eq, $in)
```

- **The list can only take away.** It never allows what `canFilterField` refuses.
- **It covers `$exists` as well.** An empty list refuses every filter.
- **A primary key or foreign key needs `$eq` and `$in`**, as the table itself reads with them. If one is missing, every use of the table fails: `Table "customers": filterOps of key field "id" must include $eq and $in`.
- `null` as a value counts as `$eq`, and a `RegExp` as `$regex`.

## Sorting {#sort}

`$sort` is an object: `{ total: -1, id: -1 }`, where `-1` means descending. The order of its keys counts. The table adds the primary key at the end, in the direction of the last field, so that pages do not overlap.

### Empty values {#nulls-placement}

With [`$nulls`](/api/sort-and-page#nulls), the user decides whether empty values come first or last. If you can do it, return `true` from `supportsNullsPlacement()`. Then you get:

```ts
{ $sort: { shippedAt: -1, id: -1 }, $nulls: { shippedAt: "last" } }
```

- A field in `$nulls` puts empty values there in **both** directions. For a field that is not in it, use what your database does.
- `$nulls` has only fields that can be empty.
- In [totals](./aggregates), a sort without `$nulls` treats an empty value as the smallest.
- With `false`, the default, the table refuses `$nulls` with `INVALID_QUERY`, and ignores `@db.sort.nulls` in the model.

`buildSelect` writes it for you. Two members of the [dialect](./sql-dialect#queries) say how your database sorts.

### How empty values behave {#empty-values}

Say how your database treats a field without a value:

```ts
override readonly emptyValues = "unknown";
```

- `"unknown"`, as in SQL: `{ note: { $ne: "x" } }`, `$nin` and `$not` do not find a row without a note.
- `"unknown-last"`: the same, and empty values stand last in an ascending `$sort`, as on PostgreSQL.
- Without it: they find the row, and empty values stand first, as on MongoDB.

Your adapter does not change by it. A client that [works offline](/http/offline#all) with a copy of a table reads it in `/meta`, and gives the same rows as your database.

## Exact text {#exact-text}

The owner of a [table with owners](/api/row-owner) must be compared exactly: if `acme` and `ACME` are equal for your database, one customer sees the rows of the other. If text ignores case or accents by default, set `comparesTextExactly` to `false`. The library then refuses such a table until the model names an exact collation:

```ts
override readonly comparesTextExactly = false;
```

If you have a collation annotation of your own, override `declaresExactText(field)` too. It returns `true` for a collation that tells every two texts apart, `false` for any other, and `undefined` if the field names none.

## Next steps

- [Related Rows](./relations)
- [Search](./search)
- [Filter Values](/api/filter-values): which values a field accepts
