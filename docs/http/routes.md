---
description: Choose the path of a controller, and serve one model on several paths.
---

# Routes

A controller is served under the name of its table: `@db.table 'orders'` gives `/orders`. You can choose another path in three places. The first that is set wins:

1. Where you [register the controller](https://moost.org/moost/controllers#register-controllers):

   ```ts
   app.registerControllers(["api/v1/orders", OrdersController]);
   ```

2. In the decorator, also in `@ReadableController` and `@ViewController`:

   ```ts
   @TableController(Order, "api/v1/orders")
   export class OrdersController extends AsDbController<typeof Order> {}
   ```

3. In the model:

   ```atscript
   @db.table 'orders'
   @db.http.path '/api/v1/orders'
   export interface Order {
       @meta.id
       id: number
   }
   ```

## One prefix for all controllers

```ts
app.registerControllers({
  prefix: "api",
  controllers: [CustomersController, OrdersController],
});
```

Here the prefix is put in front of the path that each controller has, so you get `/api/customers` and `/api/orders`. `new Moost({ globalPrefix: "api" })` does the same for the whole app.

## The path of a model in `/meta` {#value-help}

An order points to a customer. To offer [a list of customers in a form](https://ui.atscript.dev/forms/references), a user interface must know where the customers are served. So [`/meta`](./meta) of the orders carries that path at the reference:

```json
"customerId": {
  "ref": {
    "field": "id",
    "type": { "id": "Customer", "metadata": { "db.http.path": "/customers" } }
  }
}
```

You do nothing for it. The path is the one under which this app serves the model, prefixes included, whatever stands in the model or in the decorator. When no controller of the app serves the model, the value of `@db.http.path` in the model is sent, if there is one.

## One model on several paths {#several-controllers}

An app may serve the same model twice, for example once for everybody and once for an archive. Then name the controller that others should point to:

```ts
@TableController(Customer, { canonical: true })
export class CustomersController extends AsDbController<typeof Customer> {}

@TableController(Customer, "archive/customers")
export class ArchiveController extends AsDbController<typeof Customer> {}
```

References to `Customer` now carry `/customers`. For a path of your own next to the option, write `{ prefix: "main/customers", canonical: true }`.

Without `canonical: true`, the app decides like this:

| Controllers of the model                                           | Path in the references                                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| one                                                                | its path                                                            |
| several, one of them uses the path of `@db.http.path` in the model | that one                                                            |
| several, none of them does                                         | none: forms show no list to pick from, and the start logs a warning |
| two with `canonical: true` on different paths                      | none, with a warning                                                |

- `canonical: false` takes a controller out of the choice. If one other is left, it is used.
- A path with a parameter or a wildcard, such as `shop/:tenant/customers`, is never sent, because it is not a complete address.
- `/meta` of a controller always names its own path at the top, whichever controller is the canonical one. A path with a parameter is left out there too.
- A [value-help controller](./dictionaries) takes the option as the last argument of `super(…)`: `super(Country, rows, app, "countries", { canonical: true })`.
- A controller over a [writable view](./writable-views#value-help-into-the-table) also counts for the table of the view, but only when no other controller serves the table.

## Next steps

- [Read `/meta`](./meta): what else a user interface finds there
- [Serve a Dictionary](./dictionaries): a short list of values that is in no table
- [Permissions](./permissions): protect the routes
