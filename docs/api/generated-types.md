---
description: "The TypeScript types that come with a table: rows, paths, relations and keys, and the helpers to use them in your own functions."
---

# Types of a Table

Atscript writes a class for each interface into a `.d.ts` file. The class is the type of a row, and it carries more types: they let TypeScript check your filters, `$sort`, `$select` and `$with` while you type. You need this page when you write your own functions around tables.

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    email: string.email

    address?: {
        city: string
    }

    @db.rel.from
    orders: Order[]
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    total: number

    @db.rel.FK
    customerId: Customer.id

    @db.rel.to
    customer?: Customer

    @db.column.version
    version: number.int
}
```

## Helper types

```ts
import type { NavPropsOf, OwnPropsOf, PrimaryKeyOf } from "@atscript/db";
import type { Customer, Order } from "./shop.as.js";

// "id" | "email" | "address" | "address.city", but not "orders"
export type CustomerField = keyof OwnPropsOf<typeof Customer>;

// What findById() takes: number | string, the key or the unique email
export type CustomerId = PrimaryKeyOf<typeof Customer>;

// A row of the related table: Order
export type CustomerOrder = InstanceType<NavPropsOf<typeof Customer>["orders"][number]>;

export function sortBy(field: CustomerField, down: boolean) {
  return { [field]: down ? -1 : 1 };
}
```

All helpers come from `@atscript/db` and take the class, `typeof Order`:

| Helper         | Gives                                                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `OwnPropsOf`   | every field of the table by its path, such as `"address.city"`, with the type of its value                                                   |
| `FlatOf`       | the same, together with the relations                                                                                                        |
| `NavPropsOf`   | the relations, each with the class of the other table; a list for many rows. `InstanceType` makes a row of the class                         |
| `PrimaryKeyOf` | the type of the key: a single value, or an object for a key of several fields. Types of fields with a unique index of their own are included |
| `VersionKeyOf` | the name of the [version field](/api/versioning), here `"version"`                                                                           |

The type of a row is the name itself: `Order`. The types for a row to insert, to replace or to patch are in [Insert, Update, Delete](/api/crud#types).

In the map of paths,

- an object and a relation are `never`: name the fields inside instead,
- a `@db.json` field is a `string`, because its fields cannot be used in a filter,
- an optional field is also `null`, because a filter can ask for it.

The fields of another table are not in the list. `"customer.email"` is no filter for an order: use [`$some`](/api/related-filters) or load the customer with [`$with`](/relations/loading).

## The generated members {#generated-class}

The helpers read static members of the class. They exist in the `.d.ts` only, never at run time. A member is there only when the table has such a field:

| Member                 | Helper                               | Holds                                                               |
| ---------------------- | ------------------------------------ | ------------------------------------------------------------------- |
| `__flat`, `__ownProps` | `FlatOf`, `OwnPropsOf`               | the paths                                                           |
| `__navProps`           | `NavPropsOf`                         | the relations                                                       |
| `__pk`                 | `PrimaryKeyOf`                       | the key                                                             |
| `__version`            | `VersionKeyOf`                       | the version field                                                   |
| `__owner`              | `OwnerOf`                            | the fields that say [whose a row is](/api/row-owner)                |
| `__dim`, `__measure`   |                                      | the fields marked as [dimension and measure](/api/dimensions)       |
| `__write`              | `WriteOf` from `@atscript/db-client` | on a [writable view](/views/writable-views): the class of its table |

Views have the same members. Fields that come from `extends` or `annotate` are included.

## When the compiler refuses a type {#recursive-merges}

The list of paths must end. A type that contains itself is no problem here: it is listed once, and is `never` where it repeats. (SQL databases need [`@db.json`](/api/storage#working-with-json-fields) to store it.) But two types that contain each other **through [`&`](https://atscript.dev/packages/typescript/combine-types#combine-types-with)** never end:

```atscript
interface Extra {
    note?: string
}

interface Post {
    title: string
    author?: Author & Extra
}

interface Author {
    name: string
    latest?: Post & Extra
}

@db.table 'feeds'
export interface Feed {
    @meta.id
    id: string

    top?: Post
}
```

```text
flattening this type reaches mutually recursive merges; split it with named types
```

Give the combined types names, and use the names:

```atscript
interface Extra {
    note?: string
}

type PostWithNote = Post & Extra
type AuthorWithNote = Author & Extra

interface Post {
    title: string
    author?: AuthorWithNote
}

interface Author {
    name: string
    latest?: PostWithNote
}
```

Relations are not followed, so tables may point to each other as they like.

## Next steps

- [Code Generation](https://atscript.dev/packages/typescript/code-generation): everything else in the `.d.ts` file
- [Pass a query through your own function](/api/queries#pass-a-query-through-your-own-function)
- [Client](/http/client): the same types in the browser
