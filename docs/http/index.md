---
description: "Serve a table or a view as a REST API with one Moost controller class: what you get, and which page explains it."
---

# HTTP API

`@atscript/moost-db` serves a table or a view as a REST API. You write one class per table, and the requests to read, write, filter, page and search are there. It runs on [Moost](https://moost.org/moost/what), a TypeScript framework for servers.

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {}
```

```bash
curl "http://localhost:3000/orders/query?status=new&\$sort=-quantity"
```

```json
[
  {
    "id": 1,
    "product": "Green tea",
    "quantity": 2,
    "status": "new",
    "note": null,
    "customerId": 1
  }
]
```

The rules of the model hold here too: a write with a quantity of `0` is refused with a `400` that names the field.

## The requests

| Request             | What it does                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /orders/query` | [Reads rows](./crud#get-query): filter, sort, limit, related rows, [totals](./aggregates)       |
| `GET /orders/pages` | [Reads one page](./crud#get-pages), with the number of all matching rows                        |
| `GET /orders/one/1` | [Reads one row](./crud#get-one)                                                                 |
| `GET /orders/geo`   | [Finds rows near a point](/search/geo-search#http-access-get-geo), on a table with a geo index  |
| `POST /orders`      | [Inserts](./crud#post-insert) one row or several                                                |
| `PATCH /orders`     | [Changes the fields you send](./crud#patch-update), of one row or several                       |
| `PUT /orders`       | [Replaces](./crud#put-replace) one row or several                                               |
| `DELETE /orders/1`  | [Deletes one row](./crud#delete)                                                                |
| `GET /orders/meta`  | [Describes the table](./meta) for a user interface: fields, labels, what can be sorted, actions |

A [read-only controller](./setup#read-only) has only the `GET` requests.

::: warning Open until you protect it
A new controller answers everybody who can reach the server. Decide who may do what before you publish it: see [Permissions](./permissions).
:::

## Where to go next

Serve:

- [Serve a Table](./setup): install, connect the database, start the server
- [Routes](./routes): choose the path of a controller
- [Permissions](./permissions): who may read and write what
- [Limit What Clients Filter and Sort By](./query-gate): only fields that you mark
- [Serve a Dictionary](./dictionaries): a list of values that is in no table
- [Customize a Controller](./customization): add your own rules and requests
- [Translations](./i18n): labels and error messages in the language of the user

Send requests:

- [Endpoints](./crud): every request and its answer
- [Filter, Sort and Page](./query-syntax): what you can write into the URL
- [Load Related Rows](./advanced) and [Totals in the URL](./aggregates)
- [Read `/meta`](./meta): build a table or a form from the description of a model
- [Save Without Overwriting Others](./concurrency) and [Write-Only Fields](./write-only)
- [Query Parameters](./query-parameters) and [Errors](./errors), complete lists

More than reading and writing rows:

- [Actions](./actions): "ship this order" as a request with its own button
- [HTTP Client](./client): the same requests from TypeScript, with types
