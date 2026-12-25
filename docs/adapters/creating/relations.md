---
description: "How an adapter loads related rows: with no code at all, page by page for each parent, in the same request, and as a filter with $some and $none."
---

# Related Rows

[`$with`](/relations/loading) loads the items of an order together with the order. This works with every adapter: the table reads the orders first and then the items of all of them, with your `findMany`:

```ts
await orders.findMany({ controls: { $with: [{ name: "items" }] } });

// your adapter gets
// orders.findMany({ controls: {} })
// order_items.findMany({ filter: { orderId: { $in: [1, 2] } } })
```

Everything on this page is optional:

| You want                                       | Do this                                                 |
| ---------------------------------------------- | ------------------------------------------------------- |
| fast pages of related rows                     | [`findManyPerPartition`](#pages-per-parent)             |
| filters over a relation, `$some` and `$none`   | [`supportsRelationFilters`](#supports-relation-filters) |
| related rows in the answer of a remote service | [`supportsWithInRead`](#with-in-read)                   |
| your own loader                                | [`supportsNativeRelations`](#native-relations)          |

## Pages for each parent {#pages-per-parent}

`$limit: 3` on `items` means three items **per order**. The default reads all items and cuts the pages in memory. With `@atscript/db-sql-tools`, the database does it:

```ts
  override async findManyPerPartition({ filter, controls }: DbQuery, partitionBy: readonly string[]) {
    const where = sql.buildWhere(dialect, filter);
    const select = sql.buildPartitionedSelect(dialect, this.table, where, controls, partitionBy);
    return sql.stripPartitionRowNumber(this.all(select));
  }
```

`partitionBy` has the columns that point to the parent, here `["orderId"]`. `$skip` and `$limit` hold for each group of rows with the same values there, and `$sort` sorts within the group. The SQL uses `ROW_NUMBER()`.

## Filter by related rows {#supports-relation-filters}

`{ items: { $some: { quantity: { $gt: 5 } } } }` finds the [orders with such an item](/api/related-filters). By default, the table refuses it with `REL_FILTER_NOT_SUPPORTED`. Allow it, for reads, for writes or for both:

```ts
  override supportsRelationFilters(_mode: "read" | "write"): boolean {
    return true;
  }
```

With SQL, that is all. `buildWhere` writes the condition:

```sql
SELECT * FROM "orders" WHERE EXISTS (
  SELECT 1 FROM "order_items" AS "_rf1"
  WHERE "_rf1"."orderId" = "orders"."id" AND "_rf1"."quantity" > ?
)
```

::: warning If your statement gives the table an alias, say so
The condition names the outer table. With `FROM "orders" AS "t"`, pass `buildWhere(dialect, filter, { qualifier: '"t"' })`. Otherwise the database reports an unknown table, or compares the wrong columns.
:::

### In your own visitor {#relational-predicates}

Add `relation(field, op, operand)` to **every** [visitor](./filters#visitor) that sees a filter, also for counts and deletes. Without it, `walkFilter` throws. `op` is `$some` or `$none`, and `operand` has all you need, with the names of the database:

| `operand.`         | Content                                                                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`             | `"to"` (order to customer), `"from"` (order to items), `"via"` ([with a table between](/relations/many-to-many)), or `"store"`, see [below](#with-in-read) |
| `source`, `target` | `{ table, name, adapter }`: the outer and the related table. `table` is ready for a statement, `name` has no schema                                        |
| `pairs`            | `[{ source: "id", target: "orderId" }]`: which columns must be equal. Not for `"via"` and `"store"`                                                        |
| `junction`         | only for `"via"`: the table between, with its columns in `toSource` and `toTarget`, and a `filter` of its own                                              |
| `filter`           | the condition for the related row. `{}` fits every row. It can contain `$some` and `$none` again                                                           |

- **A `null` in the key is related to nothing.** `$some` is false then, and `$none` is true, even if your database says that `null` equals `null`.
- **Check `operand.kind` before you read `pairs`.** TypeScript insists on it.
- **Without subqueries**, read the keys of the related rows first, and then filter by these keys. `forEachResolvedRelation(filter, visit)` finds all such conditions, and `containsRelationFilter(filter)` tells quickly if there is one.
- **A write can have a filter on the table that it changes.** Some databases refuse this. Then read the keys first.

### Both tables in one database {#same-store}

The two tables must be reachable with one statement. The table asks `sharesStoreWith(other)`. By default, the class of the adapter and [`_transactionOwner()`](./transactions#owner) must be the same. Override it if one client serves several databases.

## Related rows in the same request {#with-in-read}

A remote service often returns an order and its items in one answer. If you return `true` from `supportsWithInRead()`, the table no longer loads relations. Instead, every read gets them in `query.controls.$with`, as a list of `TResolvedWith`:

| Property  | Content                                                                                                                                   |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`    | `"to"`, `"from"` or `"store"`. The last one is a [`@db.rel.store`](/relations/navigation#db-rel-store) relation, which has no foreign key |
| `nav`     | the field for the related rows, `"items"`                                                                                                 |
| `isArray` | `true`: return a list. `false`: return one row or `null`                                                                                  |
| `target`  | the related table: `{ table, name, adapter }`                                                                                             |
| `query`   | what its own `findMany` would get: `filter`, `$select`, `$sort`, and in `$with` the next level                                            |

This function makes the URL parameter for such a service, with [`serviceFilter`](./filters#visitor) from Filters and Sorting:

```ts
// src/expand.ts
import type { TResolvedWith } from "@atscript/db";
import { serviceFilter } from "./service-filter.ts";

export function expand(relations: TResolvedWith[]): string {
  return relations
    .map(({ nav, query }) => {
      const { $select, $sort, $with } = query.controls;
      const options: string[] = [];
      const filter = serviceFilter(query.filter);
      if (filter) options.push(`$filter=${filter}`);
      const fields = $select?.asArray;
      if (fields) options.push(`$select=${fields.join(",")}`);
      const sort = Object.entries($sort ?? {}).map(([f, dir]) => (dir === -1 ? `${f} desc` : f));
      if (sort.length) options.push(`$orderby=${sort.join(",")}`);
      if ($with?.length) options.push(`$expand=${expand($with as TResolvedWith[])}`);
      return options.length ? `${nav}(${options.join(";")})` : nav;
    })
    .join(",");
}
```

```
items($filter=quantity gt 1;$select=quantity;$orderby=quantity desc,id desc)
```

::: danger Apply every filter and every `$select`, or refuse the read
They can come from the [access rules](/http/row-access) of the server, at every level. The table does not check the related rows that you return. If the service cannot do one of them, throw [`NOT_SUPPORTED`](./errors#not-supported).
:::

- **Return every relation in every row**, with `null` or `[]` if there is nothing. If it is missing, the read fails with an error that names your adapter.
- Return the related rows as the service gives them, with its names. The table converts the names and values.
- The table refuses `$skip` and `$limit` in a relation, many-to-many relations, and a related table in another database.
- Every use of the table fails if `supportsNativeRelations()` is `true` too, or if a relation field has the name of a column.

## Your own loader {#native-relations}

If your database can join rows better than the table does, return `true` from `supportsNativeRelations()` and write `loadRelations`. It adds the related rows to `rows`:

```ts
loadRelations(rows, withRelations, relations, foreignKeys, tableResolver);
```

::: warning Here you get the names of the model
`rows` are finished: they have the names and values of the model, not those of the columns. `withRelations` is what the user wrote, `[{ name, filter, controls }]`, and nobody has checked it. The simplest way to translate, check and convert everything is to read through the related table: `tableResolver(relation.targetType())` returns it, and you call its `findMany({ filter, controls })`.
:::

You do all that the table did before:

- Apply filter, `$select`, `$sort`, `$skip` and `$limit`, the last two **per parent row**.
- Apply the filter in the model, [`@db.rel.filter`](/relations/navigation#db-rel-filter). `relationStaticFilter(relation)` returns it as `{ target, junction }`, also with the names of the model.
- A `null` in a foreign key loads nothing.
- For a name that is no relation, throw `unknownWithRelation(name)`.
- To find the foreign key in the related table, compare its target with `relationTableName` of your table. In a view, `tableName` would be wrong.

## Next steps

- [Filters and Sorting](./filters)
- [Load Related Rows](/relations/loading), as the user sees it
- [Filter by Related Rows](/api/related-filters)
