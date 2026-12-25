---
description: Install Moost, bind a controller to a model, and serve the table over HTTP.
---

# Serve a Table

You turn the tables of the [Quick Start](/guide/quick-start) into a REST API. You need its project: the models `Customer` and `Order` in `src/shop.as`, and the database `shop.db`.

## 1. Install

```bash
npm install @atscript/moost-db moost @moostjs/event-http
npm install -D vite unplugin-atscript @types/node
```

Controllers use decorators, which Node.js cannot run as they are. So this project is [built with Vite](https://atscript.dev/packages/typescript/build-setup#vite):

```js
// vite.config.js
import { defineConfig } from "vite";
import atscript from "unplugin-atscript/vite";

export default defineConfig({
  plugins: [atscript()],
});
```

Add three options to `tsconfig.json`. Without the first the server starts, but has no routes. The second lets Moost [pass your own services](https://moost.org/moost/di/) to a controller. The third gives TypeScript the types of Node.js:

```json
{
  "compilerOptions": {
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "types": ["node"]
  }
}
```

## 2. Write the server

```ts
// src/server.ts
import { createAdapter } from "@atscript/db-sqlite";
import { AsDbController, provideDbSpace, TableController } from "@atscript/moost-db";
import { MoostHttp } from "@moostjs/event-http";
import { Moost } from "moost";
import { Customer, Order } from "./shop.as";

@TableController(Customer)
class CustomersController extends AsDbController<typeof Customer> {}

@TableController(Order)
class OrdersController extends AsDbController<typeof Order> {}

provideDbSpace(createAdapter("./shop.db"));

const app = new Moost();
app.adapter(new MoostHttp()).listen(3000);
app.registerControllers(CustomersController, OrdersController);
await app.init();
```

- `@TableController(Order)` names the model. The path is the name of the table, `/orders`; [Routes](./routes) shows how to change it.
- `provideDbSpace()` tells the controllers which database to use. Call it before `app.init()`, otherwise the start fails with `No DbSpace registered under "default"`.
- For another database, change only the `createAdapter()` line. See [Connect to the Database](/guide/connect).

## 3. Start it

```bash
npx vite build --ssr src/server.ts
node dist/server.js
```

The server prints its routes. Insert a customer:

```bash
curl -X POST http://localhost:3000/customers \
  -H "Content-Type: application/json" \
  -d '{"email": "eve@example.com", "name": "Eve"}'
```

```json
{ "insertedId": 3 }
```

The answer is the id of the new customer. Use it to insert an order, and read the order back:

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"product": "Green tea", "quantity": 2, "customerId": 3}'

curl "http://localhost:3000/orders/query?customerId=3"
```

Write the path without a slash at the end: `/orders/` and `/orders/?status=new` answer `404`.

To restart the server on every change, use the [Vite plugin of Moost](https://moost.org/webapp/vite).

::: warning Your data is open now
Everybody who can reach the server can read, change and delete all rows. Add your rules before you publish it: [Permissions](./permissions).
:::

## Read-only controllers {#read-only}

`AsDbReadableController` serves only the `GET` requests. Use it for a [view](/views/), or for a table that clients must not change:

```ts
import { AsDbReadableController, ReadableController } from "@atscript/moost-db";
import { OpenOrder } from "./views.as";

@ReadableController(OpenOrder)
export class OpenOrdersController extends AsDbReadableController<typeof OpenOrder> {}
```

`POST`, `PUT`, `PATCH` and `DELETE` answer `404`. `@ViewController` is the same decorator under another name.

`AsDbController` over a view stops the start with an error, because a view has no table to write to. The exception is a [writable view](./writable-views): it reads through the view and writes to its table.

## Use your own services in a controller

Give the class a constructor and pass only the `Moost` instance on. The model comes from the decorator:

```ts
@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  constructor(
    app: Moost,
    private readonly prices: PriceService, // an @Injectable() class of yours
  ) {
    super(app);
  }
}
```

## Several databases {#several-spaces}

Register each `DbSpace` under a name, and name it in the model:

```ts
provideDbSpace(shopDb); // "default"
provideDbSpace(analyticsDb, "analytics");
```

```atscript
@db.table 'visits'
@db.space 'analytics'
export interface Visit {
    @meta.id
    id: number.int

    page: string
}
```

`@TableController(Visit, { space: "analytics" })` does the same for one controller, and wins over the model. How to sync two databases is in [Model Manifest](/sync/model-manifest#multi-database-apps-db-space).

## Build the table yourself

The decorators also take a function that returns the table, for example `() => db.getTable(Order)`. It runs during `app.init()`. The path cannot be derived then, so it is required:

```ts
@TableController(() => shopDb.getTable(Order), "orders")
export class OrdersController extends AsDbController<typeof Order> {}
```

You can pass the table itself too, `@TableController(ordersTable)`. Then the database must be connected before the file of the controller is imported, so prefer one of the other forms.

## Close the database on shutdown {#closing-spaces}

`closeDbSpaces()` closes every space you registered. Moost does not call it for you: with hot reload, the next app uses the same connection. Call it from one of your classes:

```ts
import { closeDbSpaces } from "@atscript/moost-db";
import { Controller, MoostDispose } from "moost";

@Controller()
export class Shutdown {
  @MoostDispose()
  close() {
    return closeDbSpaces();
  }
}
```

```ts
app.registerControllers(Shutdown);
app.disposeOnSignals(); // SIGTERM and SIGINT
```

A request that arrives after that is answered with `503`. The order of a shutdown is explained in the [Moost docs](https://moost.org/moost/app-dispose).

## Test without a database

`@atscript/moost-db/testing` registers an in-memory space for your models. The controllers work as they are:

```ts
import { provideTestDbSpace, resetTestDbSpaces } from "@atscript/moost-db/testing";

const db = provideTestDbSpace([Customer, Order]); // before app.init()
await db.getTable(Customer).insertOne({ email: "ada@example.com", name: "Ada" });

// at the end of the test
resetTestDbSpaces();
```

## Next steps

- [Endpoints](./crud): every request and its answer
- [Filter, Sort and Page](./query-syntax): what you can write into the URL
- [Customize a Controller](./customization): your own rules and requests
