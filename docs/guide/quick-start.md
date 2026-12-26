---
description: From an empty folder to a typed SQLite database in five minutes - describe two tables in an .as file, create them, write and read rows.
---

# Quick Start

You describe customers and orders in an `.as` file, let Atscript DB create the tables, and write and read rows with checked types. It takes about five minutes.

The database is SQLite, a file in your project, so there is no server to install. You need Node.js 22.18 or newer, because the example runs a TypeScript file directly.

## 1. Create a project

```bash
mkdir my-shop
cd my-shop
mkdir src
npm init -y
npm pkg set type=module
npm install @atscript/core @atscript/typescript @atscript/db @atscript/db-sqlite better-sqlite3
npm install -D typescript
```

`better-sqlite3` is the SQLite driver. npm may warn that its install script did not run. That is fine: the package brings ready-made binaries.

Create two files in this folder. The first one tells Atscript where your models are and which database to use, the second one is for TypeScript:

```js
// atscript.config.js
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts({ moduleExtension: ".as.js" }), dbPlugin()],
  db: {
    adapter: "@atscript/db-sqlite",
    connection: "./shop.db",
  },
});
```

```json
// tsconfig.json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true
  },
  "include": ["src"]
}
```

## 2. Describe the tables

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string
    email: string.email
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    product: string

    @expect.min 1
    quantity: number.int

    @db.default 'new'
    status: 'new' | 'shipped'

    @db.rel.FK
    customerId: Customer.id

    @db.rel.to
    customer: Customer
}
```

- `@db.table` makes a table of the interface. `@meta.id` marks its primary key, and `@db.default.increment` lets the database count it up.
- `@db.default` is the value of a field that you leave out.
- `customerId` is a foreign key: the database accepts only the id of an existing customer.
- Everything else, such as optional fields and lists, is [Atscript](https://atscript.dev/packages/typescript/interfaces-types).
- `customer` is not a column. It is the name under which you load the customer of an order.

## 3. Create the tables

```bash
npx asc -f dts,js
npx asc db sync
```

The first command generates the code and the types for `shop.as`. The second one compares your models with the database, shows a plan, and carries it out:

```text
Tables:
  + customers — created

  + orders — created
```

## 4. Write and read rows

```ts
// src/main.ts
import { createAdapter } from "@atscript/db-sqlite";
import { Customer, Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const customers = db.getTable(Customer);
const orders = db.getTable(Order);

// A customer, and an order for them
const ada = await customers.insertOne({ name: "Ada", email: "ada@example.com" });
await orders.insertOne({
  product: "Green tea",
  quantity: 2,
  customerId: ada.insertedId as number,
});

// An order together with its new customer
await orders.insertOne({
  product: "Teapot",
  quantity: 1,
  customer: { name: "Bob", email: "bob@example.com" },
});

// New orders by product, each with its customer
const open = await orders.findMany({
  filter: { status: "new" },
  controls: { $sort: { product: 1 }, $with: ["customer"] },
});
for (const order of open) {
  console.log(`${order.customer.name}: ${order.quantity} x ${order.product}`);
}

await orders.updateOne({ id: open[0].id, status: "shipped" });
console.log("new:", await orders.count({ filter: { status: "new" } }));

await db.close();
```

```bash
node src/main.ts
```

```text
Ada: 2 x Green tea
Bob: 1 x Teapot
new: 1
```

Each run adds the rows again. To start over, delete `shop.db` and run `npx asc db sync`.

## 5. Make a mistake

Change `quantity: 2` to `quantity: 0` and run `node src/main.ts`. The order is refused before it reaches the database:

```text
ValidatorError [Validation Error]: quantity: Expected minimum 1, got 0
```

Now change it to `quantity: "2"` and run `npx tsc`:

```text
src/main.ts:13:3 - error TS2322: Type 'string' is not assignable to type 'number'.
```

## 6. Change the model

Add a field to `Order`, below `status`:

```atscript
note?: string
```

Run the two commands of step 3 again. Sync adds the column, and your rows stay:

```text
Tables:
  ✓ customers — in sync
  ~ orders — altered
      + note — added
```

There is no migration file to write.

## Next steps

- [Installation](/guide/setup): PostgreSQL, MySQL, SQL Server or MongoDB instead of SQLite, and projects with Vite or another bundler.
- [Core Concepts](/guide/): the words that this documentation uses.
- [Tables and Keys](/api/tables): what you can write into a model.
- [HTTP API](/http/): a REST API for these tables.
