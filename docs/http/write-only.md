---
description: A field that clients may set but never read, such as a password hash or an API key.
---

# Write-Only Fields

Some values go in, but must never come out: an API key, a password hash. Mark such a field with `@db.writeOnly`:

```atscript
@db.table 'users'
export interface User {
    @meta.id
    id: number.int

    name: string

    @db.writeOnly
    apiKey?: string
}
```

```bash
curl -X PATCH http://localhost:3000/users \
  -H "Content-Type: application/json" \
  -d '{"id": 1, "apiKey": "k-123"}'
# {"matchedCount":1,"modifiedCount":1}

curl "http://localhost:3000/users/query?\$select=name,apiKey"
# [{"name":"Ada","id":1}]
```

Your own code still reads it: `users.findOne()` returns the key. To store it unreadable as well, add [`@db.encrypted`](/api/encryption).

## What is closed

- **Every answer.** The field is left out, also when it is asked for by name, and also in related rows that another controller loads with `$with`.
- **Every question.** A filter, a sort or a total on the field is a `400` with the code `FIELD_WRITE_ONLY`. Otherwise a client could guess the value step by step. That holds for related rows too: `user=$some(apiKey=x)`.
- **Finding a row by it.** A unique field usually works like an id: `/users/one/<value>`, or the key of a `PATCH`, a `DELETE` or an action. A write-only one does not, so nobody can try values.
- **Search.** A text or vector index that reads the field is not available over HTTP.
- **Counting on it, when it has a limit.** With `@expect.max 9999`, a `PATCH` with `{ "pin": { "$inc": 1 } }` would be refused or not, depending on the stored number. So [`$inc`, `$dec` and `$mul`](/api/update-patch#field-ops) on such a field are always a `400` with the code `FIELD_OP_UNREADABLE`. A plain number can be written, and `$inc` on a field without a limit works.

In [`/meta`](./meta) the field is there, marked `writeOnly: true`. A [form](https://ui.atscript.dev/forms/patch-rules#write-only-fields) shows an empty input for it, without the current value.

::: warning `PUT` clears it
A client cannot send back what it cannot read. `PUT` replaces the whole row, so a write-only field that is missing in the body becomes empty. Save changes with `PATCH`.
:::

## Inside an object or a list

- **A nested object:** only the marked field is left out. When a `PATCH` replaces the object without naming the field, the stored value stays. `null` clears it.
- **A list of objects, and on SQL databases a `@db.json` object:** the whole field is left out of every answer, because it is stored as one value. Keep a secret in a field of its own when clients need the rest.

It cannot be part of the key that identifies the row: then the controller does not start.

## Hide a field from some callers only

`@db.writeOnly` is the same for everybody. To decide by the role of the caller, see [Hide Fields](./field-access).
