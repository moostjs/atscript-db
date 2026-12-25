---
description: Three complete examples of write rules - one that looks at several fields, unique values under a spelling of your own, and rows that are marked instead of deleted.
---

# Recipes for Write Rules

Three rules that many apps need, built with the [write hooks](./write-hooks). To limit how many rows there are, see [Limit the Number of Rows](./row-cap).

## A rule about several fields {#cross-field-rule}

"A shipped order needs a tracking code." The model checks each field alone, and a `PATCH` contains only the changed ones: one request sets the status, an earlier one has set the code. So check the row after the write, when it is complete. Look for rows that break the rule:

```ts
import { AsDbController, TableController, type TDbWriteCheckContext } from "@atscript/moost-db";
import { ValidatorError } from "@atscript/typescript/utils";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override async checkWrite(ctx: TDbWriteCheckContext) {
    const broken = await ctx.count({
      $and: [{ $or: [...ctx.filters] }, { status: "shipped", trackingCode: { $exists: false } }],
    });
    if (broken > 0) {
      throw new ValidatorError([{ path: "trackingCode", message: "A shipped order needs one" }]);
    }
  }
}
```

```bash
curl -X PATCH http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"id": 1, "status": "shipped"}'
```

```json
{
  "message": "trackingCode: A shipped order needs one",
  "statusCode": 400,
  "errors": [{ "path": "trackingCode", "message": "A shipped order needs one" }],
  "error": "Bad Request"
}
```

The write is undone. A [form](https://ui.atscript.dev/forms/errors) shows the message at the field, because the entry names it. An empty text is a value: to refuse it too, add `{ trackingCode: "" }` with `$or`.

When a filter cannot say it, read the written rows. That is also the way for [encrypted](/api/encryption) fields, and for what is inside a list or a JSON field:

```ts
protected override async checkWrite(ctx: TDbWriteCheckContext) {
  const rows = await this.table.findMany({ filter: { $or: [...ctx.filters] } });
  for (const row of rows) {
    if (row.shippedAt && row.shippedAt < row.createdAt) {
      throw new ValidatorError([{ path: "shippedAt", message: "Is before the order date" }]);
    }
  }
}
```

- **Not in `onWrite`.** It sees only the body, so you would have to read the row and merge the patch yourself, and two requests at the same time could break the rule together.
- **Only about this row.** A rule about other rows, such as "one main address per customer", can be broken by two requests at the same time. [Lock](./row-cap) first.
- **Without transactions** (memory, MongoDB without a replica set) the wrong row is already stored. There, compare `ctx.current(i)` with `ctx.rows[i]` in [`guardWrite`](./write-hooks#guardwrite).

## Unique under your own spelling {#normalized-unique}

"Green-Tea" and "green tea" should be the same product. [`@normalize`](/api/normalization) can trim and lowercase, but it does not know your rule. Store the simplified name in a field of its own, and make that field unique:

```atscript
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.index.unique 'same_name'
    nameKey?: string
}
```

```ts
import { AsDbController, TableController, type TDbWriteGuardContext } from "@atscript/moost-db";
import { Product } from "./products.as";

export const nameKey = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

@TableController(Product)
export class ProductsController extends AsDbController<typeof Product> {
  protected override guardWrite(ctx: TDbWriteGuardContext<Product>) {
    for (const row of ctx.rows) {
      if (row.name === undefined) delete row.nameKey; // a PATCH without the name
      else row.nameKey = nameKey(row.name);
    }
  }
}
```

A second "green tea" is now a `409`. The entry has the code `UNIQUE` and `params.index` is `same_name`. The database checks this, so it also holds for two requests at the same time.

- What a client sends as `nameKey` is never stored.
- When the key is made of several fields, a `PATCH` may contain only one of them. Take the others from `await ctx.current(i)`, and skip the row when that is `null`.
- When you change the function, the stored keys are old. Calculate them again with [`rewriteRowsStep()`](/sync/programmatic#rewrite-rows), with a new `id` for each version of the function. If two products become the same, the step fails: merge them first.
- A script that writes to the table directly must pass the function as the [`guard`](/api/write-guards) option.

## Mark rows as deleted {#soft-delete}

Deleted orders should stay in the database. They need a field for the time:

```atscript
deletedAt?: number.timestamp
```

`DELETE` then sets it, reads skip the marked rows, and nobody can change them:

```ts
import type { FilterExpr } from "@atscript/db";
import {
  AsDbController,
  notFoundError,
  TableController,
  type TDbWriteGuardContext,
} from "@atscript/moost-db";
import { Inherit } from "moost";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override transformFilter(filter: FilterExpr): FilterExpr {
    return { $and: [filter, { deletedAt: { $exists: false } }] };
  }

  protected override async guardWrite(ctx: TDbWriteGuardContext<Order>) {
    const stored = await ctx.currentAll();
    if (stored.some((row) => row?.deletedAt)) throw notFoundError();
  }

  // DELETE /orders/1
  override async remove(id: string) {
    await this.parseRequest("remove"); // runs your prepareRequest()
    const filter = await this.transformOne({ id: Number(id) });
    const { matchedCount } = await this.table.updateMany(filter, { deletedAt: Date.now() });
    if (matchedCount === 0) throw notFoundError();
    return { deletedCount: 1 };
  }

  // DELETE /orders?id=1 would still delete: do not serve it
  @Inherit(false)
  override async removeComposite(): Promise<never> {
    throw new Error("not served");
  }
}
```

The client notices no difference: the answer is `{"deletedCount":1}`, and the second `DELETE` of the same order is a `404`.

- `onRemove`, `guardRemove` and the delete rules of [relations](/relations/referential-actions) do not run, because nothing is deleted.
- The unique values of a marked row are still taken.
- Orders that come [with a customer](./row-access#validatecontrols) need the same filter in `CustomersController`.
- If "archive" is a step of its own for your users, make it an [action](./actions) instead.

## Next steps

- [Limit the Number of Rows](./row-cap)
- [Check and Change Writes](./write-hooks)
