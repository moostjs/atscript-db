---
outline: deep
description: Run an action on every row that matches a filter or a search, without sending the ids - with a count first, in batches, and with a report of what was skipped.
---

# Run on Every Matching Row

A user filters the orders, finds 5,000 of them, and clicks "Cancel all". The client does not have all ids. With `queryTarget`, it sends the filter instead:

```ts
import {
  AsDbController,
  DbAction,
  DbActionTarget,
  perRow,
  TableController,
  type TDbActionTarget,
} from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  @Post("actions/cancel")
  @DbAction<typeof Order, ["status"]>("cancel", {
    label: "Cancel",
    requiredFields: ["status"],
    disabled: perRow((order) => order.status === "shipped" && "Already shipped"),
    queryTarget: { maxRows: 5_000 },
  })
  async cancel(@DbActionTarget() target: TDbActionTarget<Order>) {
    for await (const { rows } of target.batches()) {
      await this.table.bulkUpdate(rows.map(({ id }) => ({ id, status: "cancelled" as const })));
    }
    return target.summary();
  }
}
```

First count, then run:

```bash
curl -X POST http://localhost:3000/orders/actions/cancel \
  -H "Content-Type: application/json" \
  -d '{"query": {"q": "customerId=1&quantity<5", "dryRun": true}}'
# {"matched":3}

curl -X POST http://localhost:3000/orders/actions/cancel \
  -H "Content-Type: application/json" \
  -d '{"query": {"q": "customerId=1&quantity<5", "expectCount": 3}}'
```

```json
{
  "matched": 3,
  "processed": 2,
  "skipped": [{ "id": { "id": 2 }, "reason": "Already shipped" }],
  "failed": []
}
```

Show the count to the user, and send it back as `expectCount`. If the number has changed meanwhile, nothing runs.

[Atscript UI](https://ui.atscript.dev/tables/select-all-matching) offers this in its tables, and the client has [`actionOnQuery()`](./client-actions) for it. `/meta` has `"queryTarget": { "maxRows": 5000 }` at the action.

## The request {#the-request}

| Key in `query` | Meaning                                                                                                                 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `q`            | the filter as in [`/query`](./query-syntax), with `$search` and `$index` if you like. **An empty text means every row** |
| `exclude`      | ids to leave out, at most `maxIds`                                                                                      |
| `expectCount`  | the number of rows that must match, otherwise `409`                                                                     |
| `maxRows`      | a lower limit than that of the action                                                                                   |
| `dryRun`       | only count: the answer is `{ "matched": 3 }`                                                                            |

`input` for a [form](./action-forms) stands next to `query`. `ids` and `query` together are a `400`. So is everything else in `q`: `$limit`, `$sort`, `$select`, `$with`, `$vector`.

::: warning A search that cannot run is refused
`/query` [ignores `$search`](./query-syntax#count) on a table without search and returns all rows. Here that would act on every row, so it is a `400`.
:::

## Which rows {#which-rows}

The rows that match the query **and** that the caller may list **and** that the action may [run on](./action-access).

- The query is a read of the caller. `prepareRequest()` runs for it with `endpoint: "query"`, and hidden fields are unknown. Somebody who may cancel an order, but not read the list, can cancel by id only.
- If more rows match than `maxRows`, nothing runs. The default is 10,000.
- The ids are collected at the beginning. Rows that are created later are not included.
- Before each further batch the rows are checked again. A row that no longer matches is skipped with the reason `"stale"`.
- If no row matches, your method does not run, and the summary has only zeros.

`queryTargetScope()` returns the filter for the rows that count as "may list". By default that is your `transformFilter()`. Override it to refuse such requests, or to limit them more:

```ts
protected override async queryTargetScope(action: string) {
  const user = await currentUser();
  if (!user?.staff) throw new HttpError(403, "Only the staff may change all matching orders");
  return super.queryTargetScope(action);
}
```

## Batches or all at once {#batches}

| Parameter                             | The method gets                                      | Rows that are not allowed                                                                         |
| ------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `@DbActionTarget()`                   | batches of `batchSize` rows, 500 by default          | are always skipped                                                                                |
| `@DbActionIDs()` or `@DbActionRows()` | all ids at once, at most `maxIds` (1,000 by default) | [`onDisabledRows`](./action-rules#rows-batch-mode) decides: the default refuses the whole request |

A method with `@DbActionTarget()` also takes a normal request with `ids`, so you need only one. The object has:

| Member          | What it is                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `batches()`     | the batches, each with `rows` and `ids`. `rows` have only the key and the `requiredFields`. You can go through them once                                                |
| `matched`       | how many rows were found                                                                                                                                                |
| `kind`          | `"query"` or `"ids"`                                                                                                                                                    |
| `fail(id, why)` | report a row that did not work                                                                                                                                          |
| `summary()`     | the report. Return it, so that the user learns what happened. In a method with `@DbActionIDs()` you get it with [`useDbActionTarget()`](./action-rules#rows-batch-mode) |

::: warning No transaction over all batches
Each batch is on its own. When the third one fails, the first two stay. Open a [transaction](./customization#withtransaction) per batch in your method, if a batch must be complete.
:::

## When a row fails {#fail}

Catch the error of a row, report it, and go on:

```ts
for await (const { rows } of target.batches()) {
  for (const row of rows) {
    try {
      await sendToWarehouse(row); // your own
    } catch (error) {
      target.fail({ id: row.id }, error);
    }
  }
}
return target.summary();
```

```json
{
  "matched": 2,
  "processed": 1,
  "skipped": [],
  "failed": [{ "id": { "id": 7 }, "reason": "Warehouse is closed", "status": 503 }]
}
```

- `reason`, `status` and `code` are those that the error would have as an answer. An ordinary `Error` has the status 500.
- **The text of the error reaches the client**, not translated. If it may contain something internal, give a text of your own: `target.fail(id, "Could not be sent")`.
- Only the first report of a row counts. Errors with a status of 500 and more are also written to the log.

### When the method stops {#aborted}

If the method throws after it got its first batch, some rows are already changed. So the answer is still a `201` with the summary, and `aborted` tells why:

```json
{
  "matched": 1200,
  "processed": 500,
  "skipped": [],
  "failed": [
    { "id": { "id": 501 }, "reason": "Warehouse is closed", "status": 503 },
    { "id": { "id": 1001 }, "reason": "not run" }
  ],
  "aborted": { "status": 503, "message": "Warehouse is closed" }
}
```

The current batch is in `failed` with the error; its rows may be changed or not. All later rows are there with `"not run"`. **So look at `aborted` and `failed`, not only at the status.** An error before the first batch is a normal error.

## Errors {#errors}

| `code`             | Status | When                                                                                                             |
| ------------------ | ------ | ---------------------------------------------------------------------------------------------------------------- |
| `TARGET_INVALID`   | 400    | a wrong key or setting, `ids` and `query` together, a search that cannot run, or the action has no `queryTarget` |
| `TARGET_TOO_LARGE` | 400    | more rows than allowed. `cap` is the limit                                                                       |
| `TARGET_CHANGED`   | 409    | the count is not `expectCount`. `matched` is the new one                                                         |

An unknown field in `q` is the `400` of [`/query`](./errors).

## Next steps

- [Use the Query of Another Controller](./resolve-query): attach "all matching orders" to something else
- [Actions on a View](./view-actions)
- [Allow an Action by the State of a Row](./action-rules)
