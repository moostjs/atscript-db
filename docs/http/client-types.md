---
outline: deep
description: What TypeScript knows about the HTTP client - rows narrowed by $select and $with, checked filters, totals, and a view that reads one type and writes another.
---

# Types of the Client

Give the [client](./client) the class of the model, `typeof Order`, and each call is checked against it:

```ts
import { Client } from "@atscript/db-client";
import type { Order } from "./shop.as";

const orders = new Client<typeof Order>("/orders");

const rows = await orders.query({ controls: { $select: ["id", "product"] } });
rows[0].product; // string
rows[0].quantity; // error: not selected
```

- **The row has what you asked for.** `$select` with a list of names leaves the other fields out of the type. Relations are in the type only if `$with` names them. Write the list in the call: a variable of the type `string[]` is refused. A `$select` that excludes fields keeps the type of the full row.
- **Names are checked** in `filter`, `$sort`, `$groupBy`, `$select` and `$with`. A misspelled control, `$sortt`, is an error too.
- **An optional field is `string | undefined`**, but the JSON has `null` for it. Test with `row.note == null`.
- **An id can be any object of fields**: `orders.one({ product: "Cup" })` is accepted by TypeScript, because the types do not know which fields are unique. The server refuses it with a `400`.
- Without a model, `new Client("/orders")`, everything is allowed.

## Rows to write

| Type                 | For         | In short                                                                                                                                |
| -------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `InsertOf<typeof T>` | `insert()`  | all fields optional, because the types do not know which ones the server fills. The check happens [before sending](./client-validation) |
| `PatchOf<typeof T>`  | `update()`  | all fields optional, also `{ $inc: 1 }` and the [list operators](/api/array-patches)                                                    |
| `RowOf<typeof T>`    | `replace()` | required fields are required. The version may be missing                                                                                |

An optional field also takes `null`, to clear it.

## Read a view, write its table {#write-model}

A [writable view](/views/writable-views) reads through the view and writes to the table. The client knows both from the model:

```ts
import type { OrderRow } from "./views.as";

const orderRows = new Client<typeof OrderRow>("/orders");

const [first] = await orderRows.query({ controls: { $select: ["product", "customerName"] } });
first.customerName; // a column of the view

await orderRows.update({ id: 1, product: "Oat tea" });
await orderRows.update({ id: 1, customerName: "Ann" }); // error: not a field of the table
```

For other cases name the second type yourself: `Client<typeof OrderList, typeof Order>` reads the first and writes the second.

## Totals

The rows of [`aggregate()`](./client#aggregate) are typed by `$groupBy` and `$select`:

```ts
const [total] = await orders.aggregate({
  filter: { status: "new" },
  controls: {
    $groupBy: [],
    $select: [
      { $fn: "count", $field: "*", $as: "orders" },
      { $fn: "sum", $field: "quantity", $as: "pieces" },
    ],
  },
});
total.orders; // number
total.pieces; // number | null: null when no row matches
```

The rules are those of the server: see [Aggregate Reference](/api/aggregate-reference#types). For a query that you build at run time, write `orders.aggregate(query as never)`.

## Your own functions

Take the query as a parameter with the types of the client:

```ts
import type { AtscriptClientShape, ClientLike, ReadQuery } from "@atscript/db-client";

export function firstPage<T extends AtscriptClientShape>(
  client: ClientLike<T>,
  filter?: ReadQuery<T>["filter"],
) {
  return client.pages({ filter } as ReadQuery<T>, 1, 20);
}

const page = await firstPage(orders, { status: "new" });
page.data[0].product;
```

`ClientLike` instead of `Client` also accepts [a client of your own](./client-like). All types are listed in the [Client Reference](./client-api#types).

## Next steps

- [Types of a Table](/api/generated-types): what else the class carries
- [Check Before Sending](./client-validation)
