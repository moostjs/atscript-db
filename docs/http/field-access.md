---
description: Hide fields from some callers - refuse them in filters and sorts, leave them out of the rows, and cover related rows and search indexes.
---

# Hide Fields

Only the staff of the shop may see what an order cost and the internal note. For everybody else these fields should not exist. That takes two methods: `hasField()` refuses every request that names them, and `transformProjection()` leaves them out of the rows.

```ts
import type { UniqueryControls } from "@atscript/db";
import { AsDbController, TableController } from "@atscript/moost-db";
import { currentUser } from "./auth"; // your own: reads the session or the token
import { current, key } from "moost";
import { Order } from "./shop.as";

const hidden = key<string[]>("shop.hiddenFields");

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected async prepareRequest() {
    const user = await currentUser();
    current().set(hidden, user?.staff ? [] : ["cost", "note"]);
  }

  protected override hasField(path: string) {
    // hiding "address.zip" also refuses the whole "address", which would contain it
    const isHidden = current()
      .get(hidden)
      .some((field) => `${path}.`.startsWith(`${field}.`) || field.startsWith(`${path}.`));
    return !isHidden && super.hasField(path);
  }

  protected override transformProjection(select?: UniqueryControls["$select"]) {
    const fields = current().get(hidden);
    if (Array.isArray(select)) {
      const kept = select.filter((field) => !fields.includes(String(field)));
      if (kept.length > 0) return kept; // an empty list would read every field
    }
    const without: Record<string, 0> = Array.isArray(select) ? {} : { ...(select as {}) };
    for (const field of fields) without[field] = 0;
    return without;
  }
}
```

```bash
curl "http://localhost:3000/orders/query?cost>10"
```

```json
{
  "message": "Unknown field \"cost\"",
  "statusCode": 400,
  "code": "UNKNOWN_FIELD"
}
```

This is the answer for a field that does not exist (shortened: `errors` has the same entry), so nobody learns that there is one.

::: tip A field that nobody may read
A password or an API key needs no code: [`@db.writeOnly`](./write-only) in the model hides it from every caller.
:::

::: warning Use both methods
Without `transformProjection()`, a request without `$select` returns the hidden values. Without `hasField()`, a client can still find them out with a filter such as `cost>10`.
:::

::: danger The same field can be reached through a relation
`/customers/query?$with=orders` still shows the cost, and so does `/orders/query?$with=customer($with=orders)`. Close these ways too: see [Related rows](#related-rows).
:::

These two do not change [`/meta`](./meta), and they do not stop a write. See [Remove a field from `/meta`](./meta-hooks#applymetaoverlay), and [protect fields from writes](./write-hooks#onwrite).

## What `hasField` covers {#hasfield}

It is asked for every field that a request names: in filters, `$sort`, `$select`, `$groupBy`, `$having`, in totals, in `$with` and in [`$some` and `$none`](./query-syntax#relational-predicates). Fields of related rows come with their path, for example `customer.phone`; a hidden relation answers `Unknown relation "customer"`.

A part of an object can be hidden too, for example `address.zip`. Then refuse `address` as well, as the code above does: `$select=address` would return the whole object. The caller can still select `address.city`.

It cannot be `async`. So load what it needs in [`prepareRequest()`](./request-policy), as above.

### Rows named by a hidden field

When `Customer.email` is unique and hidden, it can no longer name a row. Otherwise a client could test which addresses exist:

| Request                               | Answer                                         |
| ------------------------------------- | ---------------------------------------------- |
| `/one/ada@example.com`                | `404`, as for any value that matches nothing   |
| `/one?email=ada@example.com`          | `400`, as for a field that is no key           |
| `DELETE`                              | the same as `/one`; nothing is deleted         |
| `PATCH` with `email` and without `id` | `400`: the key is missing                      |
| an [action](./action-requests) id     | `400`; the message lists only the visible keys |

The primary key and the [preferred key](/api/row-ids) can always be used, because every row has them. A write can still tell that a value exists: an insert with a taken email is a `409`.

### `$inc` on a hidden field with a limit {#operators}

If `cost` has `@expect.max 100`, then `{ "id": 1, "cost": { "$inc": 5 } }` is refused or not, depending on the stored number. So a `PATCH` with `$inc`, `$dec` or `$mul` on a hidden field with a limit is always a `400` with the code `FIELD_OP_UNREADABLE`. That holds for the operators in the body, also in related rows. What your own `onWrite()` adds is not checked.

If `hasField()` answers a `PATCH` by the right to write, override `readableFields(paths)` as well. It gets the paths of these fields, returns those that the caller may read, and may be `async`.

### Search

A search index that reads a hidden field counts as missing, because its matches would tell something about the field:

| Request                                    | Answer                                               |
| ------------------------------------------ | ---------------------------------------------------- |
| `$search` with the default index           | `400`, `No search index available`                   |
| `$search` with `$index=name`               | `400`, `Search index "name" not found`               |
| `$vector`                                  | `400`, the same for vector indexes                   |
| `/geo`                                     | `400` with `GEO_INDEX_MISSING`                       |
| `$search` without an index in the database | [searches](/search/fallback) only the visible fields |

`/meta` follows by itself: it does not list such an index, and `searchable` is off when nothing can be searched.

### Fields made from other fields

A [derived field](/api/derived-columns) is visible only while its source is. A [computed column](/views/computed-columns) and a [field that your server fills](/views/host-computed) are visible only while all their inputs are. A joined column of a view is a field of its own: hide `customerName` yourself when you hide `customerId`.

## What `transformProjection` gets {#transformprojection}

| Request                | The argument          | Return                                                       |
| ---------------------- | --------------------- | ------------------------------------------------------------ |
| no `$select`           | `undefined`           | `{ cost: 0 }` to leave one out, or a list of what to read    |
| `$select=product,cost` | `["product", "cost"]` | the list without `cost`. **An empty list reads every field** |
| `$select=-product`     | `{ product: 0 }`      | the same object with `cost: 0`                               |

- It may be `async`.
- The [currency or unit](/api/quantities#select) of a selected amount is already in the list, unless `hasField()` hides it.
- An optional object in which nothing is left for the caller is missing in the row, also when `null` is stored. So nobody can tell that it holds a hidden value.
- Afterwards the key is added again: every row has its [identifying fields](./crud#read-response-baseline).
- It is not asked for totals. There only `hasField` protects the field.
- With [`$snippet`](/search/snippets#visibility) it is called once more, with the field of the snippet. When your answer leaves the field out, there is no snippet.

## Related rows

The two methods count only for the requests of their own controller, and there a related field has its whole path. So the `cost` that the example above hides can still be read, and be used in a filter, in two ways:

| Request                                      | Close it in                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------ |
| `/orders/query?$with=customer($with=orders)` | `OrdersController`: hide the relation, `hasField("customer.orders")` returns `false` |
| `/customers/query?$with=orders`              | `CustomersController`: hide the relation `orders`, or only its field `cost`          |

A hidden relation is a `400`, in `$with` and in a filter with `$some` or `$none`.

To hide only a field of the related rows, you need two methods again. In this example `OrdersController` hides the phone number of the customer. `hasField()` refuses `$with=customer($select=phone)`. But `$with=customer` without a `$select` returns all fields, so `validateControls()` adds one:

```ts
interface WithEntry {
  name: string;
  controls?: { $select?: unknown; $with?: WithEntry[] };
}

function hidePhone(entries: WithEntry[] = []) {
  for (const entry of entries) {
    if (entry.name === "customer") {
      entry.controls ??= {};
      const { $select } = entry.controls; // a list has been checked by hasField("customer.phone")
      if (!Array.isArray($select)) entry.controls.$select = { ...($select as {}), phone: 0 };
    }
    hidePhone(entry.controls?.$with);
  }
}

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override hasField(path: string) {
    return !path.endsWith("customer.phone") && super.hasField(path);
  }

  protected override validateControls(controls: Record<string, unknown>, type: TDbControlsType) {
    const refusal = super.validateControls(controls, type);
    if (refusal) return refusal;
    hidePhone(controls.$with as WithEntry[]);
  }
}
```

## Refuse with your own text {#validateinsights}

To tell the caller that a field exists but is not for them, override `validateInsights()` instead of `hasField()`. It gets a map with every field that the request names:

```ts
protected override validateInsights(fields: Map<string, unknown>) {
  const refusal = super.validateInsights(fields);
  if (refusal) return refusal;
  if (fields.has("cost")) return "Only the staff can see the cost";
}
```

The answer is a [`400`](./errors#own-refusals) with your text. You still need `transformProjection()` for the values.

## Next steps

- [Change What `/meta` Serves](./meta-hooks): remove the field from forms and tables
- [Limit Rows](./row-access)
- [Add Data to Rows](./row-data)
