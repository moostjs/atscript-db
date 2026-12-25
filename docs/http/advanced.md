---
outline: deep
description: Load related rows in one request with $with - several relations, nested ones, and a filter, a sort and a choice of fields for each.
---

# Load Related Rows

<a id="with"></a>An order points to its customer. With `$with`, the answer has the customer in it:

```http
GET /orders/query?status=paid&$select=total&$with=customer($select=name)
```

```json
[
  { "total": 24, "id": 1, "customer": { "name": "Ada", "id": 1 } },
  { "total": 40, "id": 4, "customer": { "name": "Bob", "id": 2 } }
]
```

The names are the [relations](/relations/) of the model. [`/meta`](./meta) lists them in `relations`. The examples use the tables of [the shop](/api/queries#shop).

`$with` works on `/query`, `/pages`, `/one` and `/geo`, but not with [totals](./aggregates).

## Several relations

Separate them with a comma:

```http
GET /orders/one/2?$with=customer,items
```

| The relation leads to         | In the answer                         |
| ----------------------------- | ------------------------------------- |
| one row, such as `customer`   | an object, or `null` if there is none |
| several rows, such as `items` | a list, `[]` if there are none        |

## Filter, sort and choose fields

Everything about a relation stands in parentheses after its name, separated by `&`:

```http
GET /customers/query?$select=name&$with=orders(status!=new&$sort=-total&$limit=1&$select=total)
```

"Each customer with their largest order that is not new":

```json
[
  { "name": "Ada", "id": 1, "orders": [{ "total": 64, "customerId": 1 }] },
  { "name": "Bob", "id": 2, "orders": [{ "total": 40, "customerId": 2 }] },
  { "name": "Cleo", "id": 3, "orders": [{ "total": 49, "customerId": 3 }] }
]
```

- You can use all [filters](./query-syntax#filter), and `$sort`, `$limit`, `$skip`, `$select` and `$with`.
- `$limit` counts per row: one order for each customer.
- **This filter chooses the orders, not the customers.** To get only customers that have such an order, filter with [`$some`](./query-syntax#relational-predicates): `orders=$some(status!=new)`.
- The field that joins the two tables comes along, here `customerId`. Leave out what you do not need with a minus: `$with=customer($select=-id)`.
- There is no default limit for related rows. For a long list, always set one.

## Relations of related rows {#nested-relations}

Use a dot, or `$with` inside the parentheses if a level has settings of its own:

```http
GET /orders/one/2?$with=items.product
GET /orders/one/2?$select=total&$with=items($select=quantity&$with=product($select=name))
```

```json
{
  "total": 64,
  "id": 2,
  "items": [
    { "quantity": 2, "orderId": 2, "product": { "name": "Green tea", "id": 1 } },
    { "quantity": 1, "orderId": 2, "product": { "name": "Teapot", "id": 3 } }
  ]
}
```

A request can go **4 levels** deep, otherwise it is a `400`. The value is `WITH_CLIENT_MAX_DEPTH` in `@atscript/moost-db`. In your own code there is [no limit](/relations/loading#nested-deep-loading).

## Errors {#validation}

All of these are a `400`:

| Request                  | Code               | Message                                                                  |
| ------------------------ | ------------------ | ------------------------------------------------------------------------ |
| `$with=nope`             | `UNKNOWN_RELATION` | `Unknown relation "nope" in $with. Available relations: customer, items` |
| `$with=customerId`       | `UNKNOWN_RELATION` | the same: use the name of the relation, not of the key field             |
| `$with=customer(nope=1)` | `UNKNOWN_FIELD`    | `Unknown field "customer.nope"`                                          |
| `$select=customer.name`  | `NAVIGATION_PATH`  | use `$with=customer($select=name)`                                       |
| `$with=orders($count)`   | `INVALID_QUERY`    | `$with.0.controls.$count: Unexpected property`                           |

A relation or a field that is [hidden from the caller](./field-access) answers like one that does not exist.

::: warning The rules of the other controller do not apply
`$with=orders` does not ask the controller of the orders which rows this user may see. Limit them [in the controller that loads them](./row-access#validatecontrols).
:::

## Search {#search-fallback}

`$search`, `$vector` and `/geo` are in [Text Search](/search/), [Vector Search](/search/vector-search) and [Geo Search](/search/geo-search). How `$search` works without an index is in [Search Without an Index](/search/fallback).

## Next steps

- [Totals in the URL](./aggregates)
- [Load Related Rows](/relations/loading) in your own code
- [Write related rows](/relations/deep-operations) in one request
