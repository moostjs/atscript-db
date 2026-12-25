---
outline: deep
description: Fill the @db.compute.host fields of a view in a browser client or another server - plan the select, read, calculate, and remove what was read only for that.
---

# Fill Them in a Client

A [field that your server fills](/views/host-computed) is normally filled by the controller of the view. If you read the view in another way, for example from a service that is not written with Atscript DB, your program must do it. `planHostSelect()` works out what to read. It runs in the browser too.

```ts
import { hostComputeInputs, planHostSelect, type THostComputeFn } from "@atscript/db/meta";
import { OrderRow } from "./views.as";
import { readOrders } from "./service"; // your own: sends a $select, returns rows
import { loyaltyPoints } from "./loyalty";

// The fields to fill, each with the fields it needs
const hostComputedFields = new Map<string, readonly string[]>();
for (const [name, field] of OrderRow.type.props) {
  if (field.metadata.has("db.compute.host")) {
    hostComputedFields.set(name, hostComputeInputs(field.metadata.get("db.compute.host")));
  }
}

const fill: THostComputeFn<Record<string, any>> = async (rows, ctx) => {
  if (!ctx.fields.has("points")) return;
  const points = await loyaltyPoints(rows.map((row) => row.customerId));
  for (const row of rows) row.points = points.get(row.customerId) ?? 0;
};

export async function readRows(select?: string[]) {
  const plan = planHostSelect({ hostComputedFields, preferredId: ["id"] }, select);
  const rows = await readOrders(plan.select as string[] | undefined);
  await fill(rows, { fields: new Set(plan.requested) });
  for (const row of rows) for (const path of plan.inputsOnly) delete row[path];
  return rows;
}
```

For `readRows(["total", "points"])` the plan is:

```json
{ "select": ["total", "customerId"], "requested": ["points"], "inputsOnly": ["customerId"] }
```

| Key          | Meaning                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------- |
| `select`     | what to send to the database: never the original `$select`. `undefined` means all fields |
| `requested`  | the fields to fill                                                                       |
| `inputsOnly` | what was read only for the calculation: remove it afterwards                             |

- The names come from the model, as here, or from the `type` in [`/meta`](/http/meta). `hostComputeInputs()` reads both.
- On a server with a `DbSpace`, pass the view itself: `planHostSelect(db.getView(OrderRow), select)`. Its `hostComputedFields` is the same map.
- `planHostSelect()` takes a third parameter, a function `(path) => boolean`: may this user see the field? A field is filled only if the user may see it and everything it needs. For an object, `true` means all of it.
- If only filled fields are selected and none of them needs anything, `preferredId` is read in their place, and then removed. Without a key, give a `fallbackField`. Otherwise the call fails with `INVALID_QUERY`.
- A field with a dot in `inputsOnly`, such as `address.city`, is inside an object: remove it there. If a calculation needs a whole object and the client selected only a part of it, the object is not in `inputsOnly`: remove the other parts yourself.

## Next steps

- [Host-computed fields in the `/meta` contract](/http/meta-contract#host-computed): the exact rules, for other languages
- [Write Your Own Client](/http/client-like)
