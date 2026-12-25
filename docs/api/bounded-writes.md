---
description: Delete or update a very large number of rows a thousand at a time with limit and sort, so that other users of the database do not have to wait.
---

# Change Many Rows in Steps

One `deleteMany` over millions of rows can block the table for minutes. With `limit`, each call writes only a part of the rows, and you repeat it:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Cart } from "./cart.as.js";

const db = createAdapter("./shop.db");
const carts = db.getTable(Cart);

const lastWeek = Date.now() - 7 * 24 * 60 * 60 * 1000;
let deletedCount: number;
do {
  ({ deletedCount } = await carts.deleteMany({ changedAt: { $lt: lastWeek } }, { limit: 1000 }));
} while (deletedCount > 0);
```

```atscript
// src/cart.as
@db.table 'carts'
export interface Cart {
    @meta.id
    @db.default.increment
    id: number

    status: 'open' | 'forgotten'

    changedAt: number.timestamp
}
```

## Update in steps

`updateMany` takes the same options. The change must take the rows out of the filter, or the loop never ends:

```ts
while (true) {
  const { matchedCount } = await carts.updateMany(
    { status: "open", changedAt: { $lt: lastWeek } },
    { status: "forgotten" }, // no longer "open": the next call takes other rows
    { limit: 500, sort: { changedAt: 1 } },
  );
  if (matchedCount === 0) break;
}
```

A patch such as `{ visits: $inc() }` does not change which rows match. Then each call would change the same rows again.

## Options

| Option  | Meaning                                                                                                      |
| ------- | ------------------------------------------------------------------------------------------------------------ |
| `limit` | how many rows one call may write, a whole number from 1                                                      |
| `sort`  | which rows come first, written like [`$sort`](/api/sort-and-page). Without it, by primary key. Needs `limit` |

A wrong value, or a table without a primary key, is an `INVALID_QUERY` error.

## Repeat until 0

- **Go on until a call writes nothing**, not until it writes fewer than `limit`. When others change rows at the same time, a call can write fewer although more rows match.
- **0 means that no row matches any more.** If others keep taking the chosen rows, the call tries again by itself, and in the end throws an error with the code `SERIALIZATION_FAILURE`. You can [repeat it](/api/transactions#retrying).
- **Do not put the loop into one transaction.** Each call is complete by itself. Around all of them, a transaction would hold every lock until the end.

The REST API has no request for this. Add an [endpoint of your own](/http/errors#own-endpoints) if you need one.

## Next steps

- [Filter Rows](/api/filters)
- [Lists in `updateMany`](/api/patch-rules#update-many): why steps matter even more there
- [Transactions](/api/transactions)
