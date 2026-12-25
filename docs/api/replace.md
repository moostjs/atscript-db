---
description: Write a whole row anew with replaceOne and bulkReplace, know what a left out field becomes, and keep single fields as they are.
---

# Replace a Row

`replaceOne` writes a row anew: what you send is the whole row. Use it when you have the complete new state, for example from a form or an import. To change single fields, use [`updateOne`](/api/crud#update).

The customers of this page have a few more fields than those of [the shop](/api/queries#shop):

```atscript
// src/customer.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    email: string.email

    name: string

    phone?: string

    @db.default 'en'
    language?: string

    address?: {
        city: string
        zip?: string
    }

    createdAt?: number.timestamp.created
}
```

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Customer } from "./customer.as.js";

const db = createAdapter("./shop.db");
const customers = db.getTable(Customer);

await customers.replaceOne({ id: 1, email: "ada@example.com", name: "Ada Lovelace" });
// { matchedCount: 1, modifiedCount: 1 }
```

- The row must contain its **primary key**. A unique field such as `email` is not enough here.
- All required fields must be there. TypeScript asks for those with a default too.
- `replaceOne` never adds a row. If there is no row with this key, `matchedCount` is 0.

## What a left out field becomes

| Field in the model                  | After the replace                                                                    | Above                |
| ----------------------------------- | ------------------------------------------------------------------------------------ | -------------------- |
| optional                            | empty, whatever it was before                                                        | `phone`, `address`   |
| with a [default](/api/defaults)     | the default **again**                                                                | `language` is `"en"` |
| `number.timestamp.created`          | its first value. No replace changes it                                               | `createdAt`          |
| [create-only](/api/write-lifecycle) | its first value                                                                      |                      |
| the [row version](/api/versioning)  | one higher                                                                           |                      |
| a list of related rows              | [the rows stay as they are](/relations/deep-operations#replace-a-row-with-its-lists) |                      |

::: warning A default is filled in again
A field with `@db.default.uuid` gets a **new** id, and one with `@db.default.now` the time of the replace. Send the old value, or keep the field as shown below. For a creation time use `number.timestamp.created`.
:::

`number.timestamp.created` is protected only at the top level of the row. Inside an object it is replaced together with the object.

## Keep some fields {#keep-fields}

With `keep` you name fields that keep their stored value when the row does not contain them:

```ts
await customers.replaceOne(
  { id: 1, email: "ada@example.com", name: "Ada", address: { city: "Rome" } },
  { keep: ["phone", "address.zip"] },
);
// phone and address.zip stay, language is "en" again
```

You need it when the sender does not know all fields, for example a client that may not see `phone`.

- **A value in the row wins**, `null` too. So remove what the sender may not write before the call.
- **A kept field may be left out**, even a required one. All other rules of the model still hold.
- **`address`** keeps the whole object. **`address.zip`** keeps one field next to those that you send.
- **An object that the row leaves out stays complete** when `keep` names any part of it. Send `address: {}` to reset the rest of it, if the model allows an empty object.
- **Lists, `@db.json` and `@db.encrypted` fields** are one value: naming a part keeps all of it.
- A name that is not in the model is an `INVALID_QUERY` error. The primary key, the version, relations and fields with rules of their own (`@db.onUpdate.*`, create-only) are ignored in the list.

## Several rows

`bulkReplace` takes a list of rows, each with its key:

```ts
await customers.bulkReplace([
  { id: 1, email: "ada@example.com", name: "Ada" },
  { id: 2, email: "bob@example.com", name: "Bob", phone: "555-0102" },
]);
// { matchedCount: 2, modifiedCount: 2 }
```

## The same values for many rows: `replaceMany` {#replace-many}

`replaceMany(filter, row)` writes the same values to all rows that match a [filter](/api/filters). In spite of its name it does **not** clear what you leave out: such fields keep their stored values.

It differs from [`updateMany`](/api/crud#update-many) in one check: all required fields must be there, except the primary key. So `updateMany` is nearly always the better choice.

## Next steps

- [Row Versions](/api/versioning): replace only if nobody changed the row meanwhile
- [Write Related Rows](/relations/deep-operations): replace a row with its lists
- [Create-Only and Update-Only Fields](/api/write-lifecycle)
