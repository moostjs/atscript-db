---
description: "Let clients of the REST API filter and sort only by the fields that you mark, for example by those with an index."
---

# Limit What Clients Filter and Sort By

Clients of the [REST API](./) can filter and sort by every field of a table. On a large table that makes slow queries possible, because most fields have no index. With `'manual'` you allow only the fields that you mark:

```atscript
// src/supplier.as
@db.table 'suppliers'
@db.table.filterable 'manual'
@db.table.sortable 'manual'
export interface Supplier {
    @meta.id
    @db.default.increment
    id: number

    @db.column.filterable
    @db.column.sortable
    @db.index.plain
    name: string

    @db.column.filterable
    @db.index.plain
    country: string

    rating?: number
}
```

| Request                              | Answer                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `GET /suppliers/query?country=NL`    | the rows                                                                                     |
| `GET /suppliers/query?$sort=country` | `400`, `Sorting on field "country" is not permitted — add @db.column.sortable to enable.`    |
| `GET /suppliers/query?rating>3`      | `400`, `Filtering on field "rating" is not permitted — add @db.column.filterable to enable.` |

The code of both errors is `FIELD_NOT_PERMITTED`. The two annotations are independent: you can limit the filters and leave sorting open.

## What it covers {#covers}

- **Filters and sorts of a client**, on the primary key too: here `?id=1` is refused. `/one/1` still works.
- **Conditions from elsewhere**: `parts?supplier=$some(rating>3)` on another table, and `count(*|rating>3)` in a total.
- **Not the settings of `$with`.** `parts?$with=supplier(rating>3)` is accepted.
- **Not the values.** Every field is still in the rows. To hide one, see [Hide Fields](./field-access) or [`@db.writeOnly`](./write-only).
- **Not totals.** `$groupBy`, `$having` and functions such as `sum(rating)` work for all fields. Only `$sort` by a field in `$groupBy` needs the mark. To limit totals, use [dimensions and measures](/api/dimensions), or refuse `$groupBy` in [`validateControls()`](./row-access#validatecontrols).
- **Not your own code.** `suppliers.findMany()` can filter by every field.

## What a user interface sees {#meta}

[`/meta`](./meta) says for each field what is possible, so that [a table](https://ui.atscript.dev/tables/filtering#filterable-columns) offers no filter that would be refused:

```json
{
  "fields": {
    "name": { "sortable": true, "filterable": true, "indexed": true, "groupable": true },
    "country": { "sortable": false, "filterable": true, "indexed": true, "groupable": true },
    "rating": { "sortable": false, "filterable": false, "groupable": true, "numeric": true }
  }
}
```

What stands there is exactly what the server accepts. It includes the limits of the database, also without `'manual'`:

- A list, an object with [`@db.json`](/api/storage) and an [encrypted](/api/encryption) or [write-only](./write-only) field is never `sortable`.
- On SQL databases a JSON field has `"filterable": false, "filterOps": ["$exists"]`: a client can only ask whether it has a value.
- `indexed` is only a hint that a sort is cheap. It allows nothing and refuses nothing.

All flags are in [The `/meta` Contract](./meta-contract).

## Next steps

- [Permissions](./permissions)
- [Indexes](/api/indexes)
