---
description: Two people edit the same row - how a REST client notices it, with the row version in the request and a 409 in the answer.
---

# Save Without Overwriting Others

Two people open the same product. Both save. Without a check the second save silently undoes the first. With a version field in the model, the second save is refused with a `409`, and the client can ask what to do.

```atscript
@db.table 'products'
export interface Product {
    @meta.id
    id: number.int

    name: string
    stock: number.int

    @db.column.version
    version: number.int
}
```

The database counts the version up with each change. The rest is one rule for the client: **send the version back that you have read**.

```bash
curl http://localhost:3000/products/one/1
# {"id":1,"name":"Green tea","stock":10,"version":0}

curl -X PATCH http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"id": 1, "stock": 9, "version": 0}'
# {"matchedCount":1,"modifiedCount":1}
```

The row now has version 1. The same request again is refused:

```json
{
  "message": "version_mismatch",
  "statusCode": 409,
  "code": "VERSION_MISMATCH",
  "params": { "currentVersion": 1 },
  "kind": "version_mismatch",
  "currentVersion": 1,
  "error": "Conflict"
}
```

Test `code`, not `error`: that is the name of every status `409`. Then read the row again, show both versions or apply the change to the new one, and save with the new version. The [HTTP client](./client) throws a `VersionMismatchError` with `currentVersion` for this answer.

## What the version does {#occ-over-http}

It works the same for `PATCH` and `PUT`. The row in this table has version 4:

| Body                               | Answer                                           |
| ---------------------------------- | ------------------------------------------------ |
| `{ id: 1, stock: 8, version: 4 }`  | saved, the row has version 5                     |
| `{ id: 1, stock: 8, version: 3 }`  | `409`, `currentVersion` is 4                     |
| `{ id: 99, stock: 8, version: 4 }` | `404`, there is no such row                      |
| `{ id: 1, stock: 8 }`              | saved **without a check**, the row has version 5 |
| `{ id: 1, version: 4 }`            | the row has version 5, although nothing changed  |
| `{ id: 1 }`                        | nothing happens                                  |

- **The check is up to the client.** A body without the version always wins. To insist on it, refuse such a body in [`onWrite`](./write-hooks).
- **Do not save an unchanged form.** The version alone counts as a change, so everybody else who has the row open gets a `409`.
- The version in the body is only compared, never stored. It is also accepted as `"$cas": { "version": 4 }`. Both with different numbers are a `400`.
- Fields marked with [`@db.column.version.exempt`](/api/version-exempt) do not raise the version when you change only them and leave the version out.
- `DELETE` does not check a version.

A client needs no knowledge of the model: `versionColumn` in [`/meta`](./meta) is the name of the field, and is missing on a table without one. The field also comes along with every row, even with a `$select` that does not name it. The number is a text on a table whose store issues [its own versions](/api/version-tokens).

## Several rows

In a list, each row is checked on its own. A row with an old version is **left out without an error**, the others are saved:

```bash
curl -X PATCH http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '[{"id": 1, "name": "Tea", "version": 4}, {"id": 2, "name": "Pot", "version": 9}, {"id": 3, "name": "Mug"}]'
# {"matchedCount":2,"modifiedCount":2}
```

Three rows sent, `matchedCount` is 2: one was not saved. The answer does not say which one, so read the rows again. Compare `matchedCount`, not `modifiedCount`, which some databases report lower when a value was the same.

## In your own endpoint {#own-endpoints}

A method of your own can check the version too, and answer like the built-in requests:

```ts
import {
  notFoundError,
  UseValidationErrorTransform,
  versionMismatchError,
} from "@atscript/moost-db";
import { Body, Post } from "@moostjs/event-http";
import { Controller, Param } from "moost";
import { products } from "./db"; // db.getTable(Product)

@UseValidationErrorTransform()
@Controller("stock")
export class StockController {
  @Post(":id/take")
  async take(@Param("id") id: string, @Body() body: { count: number; version: number }) {
    const { matchedCount } = await products.updateOne({
      id: Number(id),
      stock: { $dec: body.count },
      $cas: { version: body.version },
    });
    if (matchedCount === 0) {
      const row = await products.findById(Number(id));
      throw row ? versionMismatchError(row.version) : notFoundError();
    }
    return { ok: true };
  }
}
```

The `409` contains the current version. So check first that the caller may see this row. What `@UseValidationErrorTransform()` does is explained in [Errors](./errors#own-endpoints).

## Next steps

- [Row Versions](/api/versioning): the same check in your own code, with a helper that retries
- [Errors](./errors): the other codes
- [Edit Forms in Atscript UI](https://ui.atscript.dev/tables/edit-form-occ): a form that sends the version back
