---
description: Change the body of a POST, PATCH or PUT, check it against the stored row, or refuse it - with four hooks that run before, inside and after the write.
---

# Check and Change Writes

The model already refuses wrong values. For rules that depend on the user or on the stored row, a table controller has hooks. This one notes who created an order, and refuses to change an order that is shipped:

```ts
import {
  AsDbController,
  TableController,
  type TDbWriteAction,
  type TDbWriteGuardContext,
} from "@atscript/moost-db";
import { HttpError } from "@moostjs/event-http";
import { currentUser } from "./auth"; // your own: reads the session or the token
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override async onWrite(action: TDbWriteAction, data: object | object[]) {
    if (!action.startsWith("insert")) return data;
    const user = await currentUser();
    const stamp = (row: object) => ({ ...row, createdBy: user?.id });
    return Array.isArray(data) ? data.map(stamp) : stamp(data);
  }

  protected override async guardWrite(ctx: TDbWriteGuardContext<Order>) {
    const stored = await ctx.currentAll(); // null for a new row
    if (stored.some((row) => row?.status === "shipped")) {
      throw new HttpError(409, "A shipped order cannot be changed");
    }
  }
}
```

## The order

| Step                                 | Transaction | What it sees                            | Use it to                            |
| ------------------------------------ | ----------- | --------------------------------------- | ------------------------------------ |
| [`prepareRequest`](./request-policy) | no          | the kind of request                     | refuse the request                   |
| `onWrite`                            | no          | the body of the client, not checked yet | set, remove or change fields         |
| the model checks the rows            | yes         |                                         |                                      |
| `guardWrite`                         | yes         | the checked rows, and the stored ones   | refuse, or change the rows once more |
| the write                            | yes         |                                         |                                      |
| `checkWrite`                         | yes         | the rows as they are stored now         | refuse by the result                 |

To refuse, throw an [`HttpError`](https://moost.org/webapp/errors) with the status that you want. Inside the transaction that undoes everything, also what the hook itself has written.

## Change the body: `onWrite` {#onwrite}

| `action`                                  | Request                | `data`    |
| ----------------------------------------- | ---------------------- | --------- |
| `insert`, `replace`, `update`             | `POST`, `PUT`, `PATCH` | an object |
| `insertMany`, `replaceMany`, `updateMany` | the same with a list   | a list    |

Return the data in the same form.

- **Handle both forms.** If you only change an object, a client avoids your rule by sending a list with one row.
- The data comes from the client. Texts are [trimmed or lowercased](/api/normalization) as the model says, but nothing is checked: a field can have any type.
- `undefined`, or a value in another form, is a `500` with `Not saved`. So never return `undefined` to refuse.
- It runs outside the transaction. This is the place for a call to another service.

To protect a field, remove it from the data. The caller then cannot set it:

```ts
protected override async onWrite(_action: TDbWriteAction, data: any) {
  const user = await currentUser();
  if (!user?.staff) for (const row of [data].flat()) delete row.cost;
  return data;
}
```

### Keep a field on `PUT` {#keptonreplace}

A `PUT` empties every field that the body leaves out, so it would now delete the stored `cost`. Name the fields that keep their value:

```ts
protected override async keptOnReplace() {
  const user = await currentUser();
  return user?.staff ? undefined : ["cost"];
}
```

A field named here may be missing even if the model requires it. A value that is still in the row is written, so you need both methods. In the database layer this is the option [`keep`](/api/replace#keep-fields).

## Check against the stored row: `guardWrite` {#guardwrite}

| Key                       | What it is                                                                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.action`              | as in `onWrite`                                                                                                                                                                                                       |
| `ctx.rows`                | the checked rows. For `POST` and `PUT` the defaults are filled in, except those that the database makes. For `PATCH` they have only the key and the fields to change. You may change the rows; they are checked again |
| `ctx.current(i)`          | the stored row for `ctx.rows[i]`, or `null`. It is read once, inside the transaction                                                                                                                                  |
| `ctx.currentAll()`        | the same for all rows with one query                                                                                                                                                                                  |
| `ctx.expectedVersions[i]` | the [version](./concurrency) that the client sent, if there is one                                                                                                                                                    |

What you write to other tables here is part of the same transaction.

::: warning Inside a transaction
- **Do not call another service.** On SQLite all other writes wait meanwhile, and a request to your own server waits for itself: see [SQLite](/adapters/sqlite#concurrency-and-transactions).
- **Do not catch a database error and go on.** On PostgreSQL every later statement fails.
- On MongoDB the function may run twice, when the database repeats the transaction.
- MongoDB without a replica set, and memory, have no transactions. A row that you wrote before you throw stays.
:::

## Check the result: `checkWrite` {#checkwrite}

After the write, `checkWrite()` can ask the database about the new rows. Here no order may belong to a blocked customer, whichever request led to it:

```ts
protected override async checkWrite(ctx: TDbWriteCheckContext) {
  const good = await ctx.count({
    $and: [{ $or: [...ctx.filters] }, { customer: { $some: { blocked: false } } }],
  });
  if (good !== ctx.filters.length) throw new HttpError(409, "This customer is blocked");
}
```

`ctx.filters` has one filter for each row that was really written, by its key. It is empty when no row matched. `ctx.count(filter)` counts rows of this table in the same transaction.

So this is also the place for a log. The entries exist only if the orders were stored:

```ts
protected override async checkWrite(ctx: TDbWriteCheckContext) {
  const written = await this.table.findMany({
    filter: { $or: [...ctx.filters] },
    controls: { $select: ["id"] },
  });
  await auditLog.insertMany(written.map(({ id }) => ({ orderId: id, text: ctx.action })));
}
```

- It runs once per request, after all related rows are written. It does not run for deletes.
- When `ctx.transactional` is `false` (memory, MongoDB without a replica set), throwing does not undo the write. Check in `guardWrite` there.

More examples are in [Recipes for Write Rules](./write-rules).

### Time series {#usescheckwrite}

A [time series](/adapters/mongodb-time-series#http) of MongoDB cannot read a written row back, so it refuses a write with `checkWrite` (`INSERT_ONLY`). If a [base class](./request-policy#base-class) of yours has the method for all tables, switch it off for these, and check the rows in `guardWrite`:

```ts
protected override usesCheckWrite() {
  return super.usesCheckWrite() && !this.table.timeSeries;
}
```

It is asked once, when the controller is created, so it cannot depend on the request. Without a check in `guardWrite`, the rows are not checked at all.

## Deletes {#deletes}

`guardRemove()` runs in the transaction of the delete, and can read the row:

```ts
protected override async guardRemove(ctx: TDbRemoveGuardContext<Order>) {
  const order = await ctx.current();
  if (order?.status === "shipped") throw new HttpError(409, "A shipped order cannot be deleted");
}
```

- `ctx.current()` is `null` when there is no such row. The `404` comes after your method.
- `ctx.id` is the id, `ctx.filter` the filter that finds the row.
- `onRemove(id)` runs before, outside the transaction. Return the id, or throw. `undefined` is a `500` with `Not deleted`.
- To have no `DELETE` at all, [leave the request out](./crud#serving-some-operations). To only mark rows as deleted, see [Mark rows as deleted](./write-rules#soft-delete).

## What is stored after an error {#thrown-errors}

| What failed                                            | Status                 | Stored                                                          |
| ------------------------------------------------------ | ---------------------- | --------------------------------------------------------------- |
| the body is no object, or a list of something else     | `400`                  | nothing; no hook ran except `prepareRequest`                    |
| `onWrite`, `onRemove`                                  | yours, or `500`        | nothing                                                         |
| the rules of the model, before or after `guardWrite`   | `400`                  | nothing; what the guard wrote is undone                         |
| `guardWrite`, `guardRemove`, `checkWrite`              | yours                  | nothing                                                         |
| the [version](./concurrency) is old, or no row matched | `409`, `404`, or `200` | not the row, but **what the hooks wrote to other tables stays** |

"Nothing" needs a database with transactions. All other errors are in [Errors](./errors).

## What the hooks do not see

- Related rows inside a body are written without the hooks of their own controller. A body can contain them only when the model [allows it](/relations/deep-operations#depth-limit).
- `table.insertOne()` in your own code runs no controller hook. Give it the same functions as the options [`guard` and `check`](/api/write-guards).

## Next steps

- [Recipes for Write Rules](./write-rules): several fields, unique values, deleted rows
- [Limit the Number of Rows](./row-cap)
- [Limit Rows](./row-access)
