---
description: Keep links and saved ids working after a key was renamed - resolveRowIds maps an old id to the current one for reads, deletes and actions.
---

# Accept Renamed Ids

A product was renamed from `TEA-1` to `TEA-GREEN-1`, but there are still links with the old number. Store each rename in a table:

```atscript
@db.table 'old_skus'
export interface OldSku {
    @meta.id
    oldSku: string

    newSku: string
}
```

Then override `resolveRowIds()`. It gets the ids of a request, and returns the current ones:

```ts
import {
  AsDbController,
  TableController,
  type TDbRowIdInput,
  type TDbRowIdsContext,
} from "@atscript/moost-db";
import { oldSkus } from "./db"; // db.getTable(OldSku)
import { Product } from "./shop.as"; // `sku` is unique

@TableController(Product)
export class ProductsController extends AsDbController<typeof Product> {
  protected override resolveRowIds(ids: readonly TDbRowIdInput[], ctx: TDbRowIdsContext) {
    return Promise.all(ids.map((id) => this.currentId(id, ctx)));
  }

  private async currentId(id: TDbRowIdInput, ctx: TDbRowIdsContext) {
    const sku = typeof id === "object" ? id.sku : id;
    if (typeof sku !== "string" || (await this.canReach(sku, ctx))) return id;
    const renamed = await oldSkus.findOne({ filter: { oldSku: sku } });
    if (!renamed || !(await this.canReach(renamed.newSku, ctx))) return id;
    return typeof id === "object" ? { sku: renamed.newSku } : renamed.newSku;
  }

  private async canReach(sku: string, ctx: TDbRowIdsContext) {
    return (await this.table.count({ filter: { $and: [{ sku }, ctx.overlay ?? {}] } })) > 0;
  }
}
```

```bash
curl http://localhost:3000/products/one/TEA-1
```

```json
{ "id": 1, "sku": "TEA-GREEN-1", "name": "Green tea", "version": 0 }
```

## Which requests

| `ctx.purpose` | Request                                                    | `ids`                                                                          |
| ------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `"one"`       | `GET /one/:id`, `/one?…`                                   | one id: the text of the path, or an object for the form with parameters        |
| `"remove"`    | `DELETE`, both forms                                       | the same                                                                       |
| `"available"` | [`/meta/actions`](./action-availability#available-actions) | the same                                                                       |
| `"action"`    | an [action](./action-requests)                             | objects, one or many. `ctx.action` is its name, `ctx.level` is `row` or `rows` |

The method runs once per request, after the request itself was checked, and before a row is read. Handlers and other hooks see only the new ids. Error messages and summaries name the ids that the client sent.

It does not run for `POST`, `PATCH` and `PUT`. In `{ "sku": "TEA-1", … }` the server cannot know whether `sku` names the row or is the new value.

## What you return

- One id for each id you got, in the same order. Anything else is a `500`.
- **An id that names a row stays as it is.** A new product may have got the number `TEA-1` since then, and it comes first.
- An id that you do not know stays as it is too. The request then gets its normal `404`.
- A text or a number is looked up like the id in a path. An object must name a key of the table that the caller may see. For `"action"` it is always an object.

When two old ids of an action lead to the same row, the handler gets it once.

## Do not reveal hidden rows

`ctx.overlay` is the filter that [limits the rows](./row-access) of this caller, or `undefined`. The server applies it afterwards again, so nobody reaches a hidden row. But your method can still tell that there is one:

- Look only inside `ctx.overlay`, as in the example.
- Do not throw for an unknown id. An error of its own shows which ids once existed.
- Do not write the new id into an error or a log that the client can read.

Then an old id of a hidden row, an unknown id and a wrong id all get the same answer.

## Next steps

- [Name a Row](/api/row-ids): which keys a request can use
- [Limit Rows](./row-access)
