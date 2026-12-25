---
description: Notice that somebody else has changed a row since you read it - a version field, $cas in updates and replaces, and a helper that reads again and retries.
---

# Row Versions

You read a row, somebody else changes it, and then you save your copy: their change is lost. With a version field in the row, your write is refused instead, and you can read the row again. This is also called optimistic concurrency control.

```atscript
// src/product.as
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    name: string

    price: number

    @db.column.version
    version: number.int
}
```

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Product } from "./product.as.js";

const db = createAdapter("./shop.db");
const products = db.getTable(Product);

const product = await products.findById(1); // { id: 1, name: "Green tea", price: 12, version: 0 }
if (!product) throw new Error("No such product");

const { matchedCount } = await products.updateOne({
  id: 1,
  price: product.price + 1,
  $cas: { version: product.version }, // only if the row still has this version
});
if (matchedCount === 0) {
  // somebody else was faster, or the row is gone
}
```

`$cas` stands for "compare and set". A mismatch is not an exception: nothing is written, and `matchedCount` is 0.

## The version field {#the-db-column-version-annotation}

- A table has at most one. It must be a required number, best `number.int`.
- **It starts at 0, and each write raises it by 1**, also a write without `$cas`. Otherwise others could not notice your change.
- **You never write it.** Leave it out of an insert. An update or replace that sets it is refused with `VERSION_COLUMN_WRITE`. This also happens when you send back a row as you read it: take `version` out of the row and put it into `$cas`.
- In `$cas` you use the name of the field, also if the column has [another name](/api/tables#custom-column-names).

Some writes do not raise it: an update that contains only the key, an update of only [exempt fields](/api/version-exempt), and changes that bypass Atscript DB, for example with SQL of your own. For those, raise the number in the same statement, or add a trigger to the table.

## Which writes take `$cas` {#cas}

| Call                        | With `$cas`                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `updateOne`                 | yes, together with [`$inc` and list operators](/api/update-patch) too                                                           |
| `replaceOne`                | yes, the same                                                                                                                   |
| `bulkUpdate`, `bulkReplace` | each row has its own. Rows with an old version are **skipped without an error**: compare `matchedCount` with the number of rows |
| `updateMany`                | refused. It raises the version of each row, but cannot check it                                                                 |
| `deleteOne`, `deleteMany`   | no. Put the version into the filter: `deleteMany({ id: 1, version: 4 })`                                                        |

A patch with only the key and `$cas` raises the version and changes nothing else. What this is good for is in [Raise a Version Without a Change](/api/version-touch).

## Read again and retry {#withoptimisticretry-the-retry-helper}

When your code can calculate the change again from the new row, let `withOptimisticRetry` do the loop. It reads the row, calls your function, and writes the patch with `$cas`. If somebody was faster, it starts over:

```ts
import { withOptimisticRetry } from "@atscript/db";

await withOptimisticRetry(products, { id: 1 }, (row) => ({
  price: Math.round(row.price * 1.1),
}));
```

- The second argument is a [filter](/api/filters) for the row, usually its key.
- **Your function can run several times.** It should only calculate the patch, and not send mails or write to other tables. It may be `async`.
- Return `{}` or nothing if there is nothing to change. Then nothing is written.
- An error that you throw in it ends the loop and comes out of the call.

| Option              | Default | Meaning                                                                           |
| ------------------- | ------- | --------------------------------------------------------------------------------- |
| `maxAttempts`       | `5`     | after so many attempts it throws a `CasExhaustedError`                            |
| `delay`             | none    | `async (attempt) => { … }` to wait before the next attempt                        |
| `guard`, `check`, … |         | [options of `updateOne`](/api/crud#options). An error thrown there is not retried |

A missing row throws a `DbError` with the code `NOT_FOUND`, a table without a version field `INVALID_QUERY`.

### `CasExhaustedError` {#casexhaustederror}

It means that the row changed each time. It is a `DbError` with the code `CAS_EXHAUSTED`, and has the fields `attempts` and `lastSeenVersion`. Try later, or [lock the row](/api/locking-reads) instead.

## A code that works only once

A voucher must be used by one order only, even if two requests arrive at the same moment. The customer has a list of codes and a version:

```atscript
// src/customer.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    vouchers: string[]

    @db.column.version
    version: number.int
}
```

```ts
import { withOptimisticRetry } from "@atscript/db";

export async function useVoucher(customerId: number, code: string): Promise<boolean> {
  let used = false;
  await withOptimisticRetry(customers, { id: customerId }, (customer) => {
    used = customer.vouchers.includes(code);
    if (!used) return {};
    return { vouchers: customer.vouchers.filter((other) => other !== code) };
  });
  return used;
}
```

Of two calls with the same code, one gets `true` and the other `false`.

::: warning Set the result anew in each attempt
`used` is assigned in every run of the function. With `if (…) used = true`, a first attempt that loses would leave `true` behind, and the code would work twice.
:::

## Over HTTP

The REST API does the check for a client that sends the version back. The answer to an old one is a `409`: see [Save Without Overwriting Others](/http/concurrency).

## Versions from the store {#version-token}

If the store behind your own adapter gives out versions, the field can hold those: see [Versions Issued by the Store](/api/version-tokens).

## Next steps

- [Fields That Do Not Raise the Version](/api/version-exempt): view counters and the like
- [Raise a Version Without a Change](/api/version-touch)
- [Lock Rows While You Read](/api/locking-reads)
