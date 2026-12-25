---
description: Store email addresses and codes in one form with @normalize annotations, so that lookups and unique fields do not depend on spaces or capital letters.
---

# Trim and Lowercase Values

People type `" Ann@Example.COM "` and mean `ann@example.com`. With `@normalize.*` in the model, every write stores the clean form, and a lookup finds the row however it was typed:

```atscript
// src/customer.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    @normalize.trim
    @normalize.lowercase
    email: string.email

    @normalize.trim
    name: string
}
```

```ts
await customers.insertOne({ email: "  Ann@Example.COM ", name: " Ann " });
// stored: { id: 1, email: "ann@example.com", name: "Ann" }

await customers.findById("ANN@example.com"); // finds her
await customers.insertOne({ email: "ann@example.com", name: "Twin" }); // CONFLICT
```

There are `@normalize.trim`, `@normalize.lowercase` and `@normalize.uppercase`: see the [annotations of Atscript](https://atscript.dev/packages/typescript/annotations-reference#normalize-annotations-normalize).

## What is changed

- **Every insert, update and replace**, also of related rows and of items in a [list patch](/api/array-patches). Your own object stays as it is.
- **First the change, then the check.** So a rule such as `@expect.pattern '^[a-z@.]+$'` sees the lowercase text.
- **Defaults** from the model as well.
- **Not** what a [write guard](/api/write-guards) sets: its values are checked, but not changed.

To see the result without writing, call `customers.normalizePayload(row, "insert")`.

## What a lookup changes {#normalized-lookups}

| Changed like the stored value                                             | Compared as you wrote it                                                        |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `{ email: "…" }`, `$eq`, `$ne`, `$in`, `$nin` in a [filter](/api/filters) | `$regex`                                                                        |
| ids: `findById`, `deleteOne`, and the key in `updateOne`                  | `$gt`, `$gte`, `$lt`, `$lte`                                                    |
| the same in the URL of the REST API                                       | [text search](/search/), `$having` and conditions of [totals](/api/aggregation) |

## Rows from before {#existing-rows}

::: warning Old rows are not found any more
The annotation changes no stored row. If `"OLD@Example.com"` is in the table, a lookup now searches for `"old@example.com"` and does not find it. An update by this email finds nothing either.
:::

So rewrite the old rows once, in a [data step](/sync/data-steps) of the sync that brings the annotation. It writes each value back, by the `id`:

```ts
import { syncSchema } from "@atscript/db/sync";

// List all models of your app: sync deletes the tables that are missing here
await syncSchema(db, [Customer], {
  dataSteps: [
    {
      id: "customers-clean-emails",
      async run(space) {
        const table = space.getTable(Customer);
        const rows = await table.findMany({
          filter: {},
          controls: { $select: ["id", "email", "name"] },
        });
        for (const row of rows) await table.updateOne(row);
      },
    },
  ],
});
```

- **The list must be complete.** A table that was synced before and is missing in it is deleted with all its rows. A [generated list](/sync/model-manifest) never forgets one.
- If two old rows become the same, the step fails with `CONFLICT` and is undone. Merge such rows first.
- If the primary key itself has the annotation, the table cannot address the old row. Then write through the adapter, `space.getAdapter(Customer)`, and get the clean values from `normalizeWritePayload(Customer, row, "replace")`. Rewrite the foreign keys that point to them in the same step.

## Next steps

- [Compare Text](/api/collation): ignore case in comparisons, but store the text as it was typed
- [Filter Rows](/api/filters)
- [Validate Rows](/api/validation)
