---
description: What a write checks before it touches the database, and how to check a whole import without writing it.
---

# Validate Rows

Every write checks its rows against the [rules in the model](https://atscript.dev/packages/typescript/validation-rules), before the database is touched. A wrong row throws a `ValidatorError`, and nothing is written.

With `validateRows` you check rows without writing them, for example to show all mistakes of an import at once:

```ts
const problems = await customers.validateRows([
  { email: "dan@example.com", name: "Dan" },
  { email: "not an email", name: "Eve" },
  { name: "Finn" },
]);
```

```text
[
  { index: 1, path: "email", message: "Invalid email format.", code: "EMAIL", params: {} },
  { index: 2, path: "email", message: "Expected string, got undefined", code: "TYPE", params: { … } }
]
```

`index` is the position in your list. An empty answer means that all rows are fine. The examples use [the shop](/api/queries#shop).

## Options of `validateRows`

```ts
await orders.validateRows(rows, "insert", { fk: true });
```

- **The kind of write**: `"insert"` (default), `"replace"` or `"patch"`. The rows are checked as that write would check them: with its [defaults](/api/defaults), and [normalized](/api/normalization). Your own rows stay as they are.
- **`fk: true`** also looks up every foreign key in the database. A key that names no row is a problem with the code `FK_MISSING`: `References a non-existent record in "customers" (99)`. Rows with other mistakes are not looked up.

It does not find everything. Whether a unique value is taken only shows when you write: see [Skip or Update Existing Rows](/api/upsert).

## What each write checks {#purposes}

| Write                                   | What must be there                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `insertOne`, `insertMany`               | all required fields without a default. A generated key can be left out                                    |
| `updateOne`, `bulkUpdate`, `updateMany` | nothing. The fields that are there must be right, and [nested objects complete](/api/patch-rules#objects) |
| `replaceOne`, `bulkReplace`             | all required fields, except those with a default                                                          |

The result of `$inc`, `$dec` and `$mul` is checked by the write itself, because it depends on the stored row: see [Limits of a number](/api/patch-rules#limits). `validateRows` cannot check it.

A field that the model does not know is refused: `nick: Unexpected property`. To drop such fields instead, write [`@expect.unknownProps 'strip'`](https://atscript.dev/packages/typescript/validation-rules#unknown-fields) above the table. `'ignore'` works only on an object with `@db.json`, which keeps the extra fields: a table has only the columns of its model. With several rows, the path begins with the position: `[1].email`. An error lists at most ten problems, `validateRows` lists them for each row.

## Answer a dry run over HTTP

Throw the problems as one `ValidatorError`. Then the client gets the [usual `400`](/http/errors), with the same paths as for a real import:

```ts
import { ValidatorError } from "@atscript/typescript/utils";

const problems = await customers.validateRows(rows);
if (problems.length > 0) {
  throw new ValidatorError(
    problems.map(({ index, ...problem }) => ({ ...problem, path: `[${index}].${problem.path}` })),
  );
}
```

In an endpoint of your own this needs [`@UseValidationErrorTransform()`](/http/errors#own-endpoints).

## Check one object without a table

`getValidator` returns the [validator](https://atscript.dev/packages/typescript/validation) that a write uses. It fills in no defaults and normalizes nothing:

```ts
const validator = customers.getValidator("insert");
if (!validator.validate(data, true)) {
  console.log(validator.errors);
}
```

The names are `"insert"`, `"bulkUpdate"` for a patch and `"bulkReplace"` for a replace.

## Rows that are stored already {#tightened-json}

A new rule in the model does not check or change stored rows. They are only noticed when you write them again. For a list or an object with `@db.json` this happens easily, because it is always written as a whole. So correct the old rows once, together with the change of the model: see [Bring Stored Rows in Line](/sync/rewrite-rows).

To write a row past all rules, for example in a test, use the adapter: `db.getAdapter(Customer).insertOne(row)`. It checks nothing, fills in no defaults and **does not encrypt**. The row needs the names of the columns, so on SQL databases `address__city` instead of an object.

## Next steps

- [Trim and Lowercase Values](/api/normalization)
- [Check a Write in Its Transaction](/api/write-guards): rules that need the stored row
- [Handle Errors](/api/db-errors)
