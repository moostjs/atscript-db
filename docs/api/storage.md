---
description: "Store a nested object as one column per field, or as one JSON value with @db.json: what each of them can do, and how to choose."
---

# Nested Objects and JSON

A nested object needs no annotation. On SQL databases each of its fields becomes a column of its own:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    id: number

    name: string

    address?: {
        city: string
        country: string
    }

    @db.json
    settings?: {
        theme: string
        newsletter: { topics: string[] }
    }
}
```

| Field      | Columns                             |
| ---------- | ----------------------------------- |
| `address`  | `address__city`, `address__country` |
| `settings` | `settings`, one JSON value          |

Your code sees objects in both cases:

```ts
import { Customer } from "./shop.as.js";

const customers = db.getTable(Customer);

await customers.insertOne({
  id: 1,
  name: "Ada",
  address: { city: "Berlin", country: "DE" },
  settings: { theme: "dark", newsletter: { topics: ["tea"] } },
});

await customers.findMany({
  filter: { "address.city": "Berlin" },
  controls: { $select: ["name", "address"] },
});
// [{ name: "Ada", address: { city: "Berlin", country: "DE" } }]
```

MongoDB and the memory database keep both objects as they are.

## Columns or JSON

On SQL databases the two differ in what you can do:

|                                                  | Columns (default)             | `@db.json`                            |
| ------------------------------------------------ | ----------------------------- | ------------------------------------- |
| Filter, sort and group by a field inside         | yes, `"address.city"`         | only on MongoDB and in memory         |
| `$select` a field inside                         | yes                           | only on MongoDB and in memory         |
| [Index](/api/indexes) and foreign key on a field | yes                           | no, but see [below](#derived-columns) |
| Update a single field                            | [possible](/api/update-patch) | no, you send the whole object         |
| Difference between `{}` and `null`               | no, both read as `null`       | yes                                   |
| Add a field to the object later                  | a new column                  | no change of the table                |

Take the default for objects that you search or sort by. Take `@db.json` for data that you only read and write as a whole, such as settings or the answer of another service.

**Lists and tuples are always JSON**, without an annotation. On MongoDB they are native arrays. For a list that you want to filter by, see [Filter by a List Field](/api/list-filters).

## Working with JSON fields

On SQL databases a path into a JSON field is refused before the query runs, with `INVALID_QUERY`:

```text
Cannot filter on "settings.theme" — inside JSON-stored column "settings"
```

The only filter on such a field is `$exists`:

```ts
await customers.count({ filter: { settings: { $exists: true } } }); // 1
```

- The value comes back as you wrote it, including empty objects and `null`. PostgreSQL and MySQL may change the order of the properties.
- An update replaces the whole value. [Merging](/api/patch-rules) and `$inc` do not work inside it.
- `customers.jsonParents` lists the JSON fields of a table on SQL databases. That helps when you write a permission layer: such a value can only be shown or hidden as a whole.

If you change an object with data from columns to `@db.json`, read [what sync does with the values](/sync/change-fields#json) first.

**A type that contains itself**, such as `interface Comment { text: string, reply?: Comment }`, has no end as columns. SQL databases refuse the table with `its type contains itself`. Put `@db.json` on such a field.

## Objects that can be missing {#object-null-tests}

`address?` may be left out, so all its columns accept `NULL`, also `city`, which is required inside the object. TypeScript and the validation still ask for `city` as soon as you send an address.

An object whose fields are all empty reads as `null`. You can filter by that on every database:

```ts
await customers.count({ filter: { address: null } }); // 0: no address
await customers.count({ filter: { address: { $ne: null } } }); // 1: has one
```

- `$exists` works too. Other comparisons with the whole object are refused: compare its fields.
- On MongoDB and in memory an object without any value, such as `{}`, counts as `null` here as well.
- Setting the object to `null`, or replacing the row without it, empties all its columns, also those with a [default](/api/defaults).
- Over HTTP, `?address=null` works if the user may see all fields of the object, and none of them is encrypted or [write-only](/http/write-only).

## Unions {#unions}

A field that can hold one of several objects, for example a card or a bank transfer, is stored in columns too. See [Optional Objects and Unions](/api/unions).

## Derived columns {#derived-columns}

You can keep an object as JSON and still filter by one of its fields: copy that field into a column of its own. See [Index a Field Inside JSON](/api/derived-columns).

## Next steps

- [Optional Objects and Unions](/api/unions)
- [Index a Field Inside JSON](/api/derived-columns)
- [Change Parts of a Row](/api/update-patch): change one field of a nested object
- [Encrypt Fields](/api/encryption): an encrypted object is one text column
