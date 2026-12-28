---
description: Tell the errors of a write apart in your code - wrong values, taken unique values, broken references and errors that you can retry - and show them at the right field.
---

# Handle Errors

A refused call throws one of two errors:

- a **`ValidatorError`** when a value breaks a rule of the model, before the database is asked,
- a **`DbError`** for everything else, with a `code` that says what.

```ts
import { DbError, isConflict } from "@atscript/db";
import { ValidatorError } from "@atscript/typescript/utils";

try {
  await customers.insertOne({ email: "ada@example.com", name: "Ada" });
} catch (error) {
  if (error instanceof ValidatorError) {
    console.log("wrong values:", error.errors);
  } else if (isConflict(error)) {
    console.log("exists already:", error.errors[0].path); // exists already: email
  } else if (error instanceof DbError && error.code === "FK_VIOLATION") {
    console.log("refers to a missing row:", error.errors[0].path);
  } else {
    throw error;
  }
}
```

Both have `errors`, a list with one entry per problem: `path` names the field, `message` is the text, and most entries have a `code` and `params`. **Decide by codes, not by messages**, because texts may change.

## The codes you will meet

| `error.code`                                        | What happened                                                                                                                                                  | What to do                                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `CONFLICT`                                          | a unique value is taken, or other rows refer to the row that you delete                                                                                        | tell the user, or [skip such rows](/api/upsert)                                |
| `FK_VIOLATION`                                      | a foreign key names a row that does not exist                                                                                                                  | tell the user                                                                  |
| `RULE_VIOLATION`                                    | a trigger or a `CHECK` rule of [your database](#rule-violation) refused the write                                                                              | tell the user                                                                  |
| `INVALID_QUERY`                                     | a mistake in the call: an unknown field in a filter, an update without a key                                                                                   | correct your code                                                              |
| `NOT_SUPPORTED` and other codes with this ending    | this database cannot do it                                                                                                                                     | see [the differences](/adapters/differences)                                   |
| `VERSION_COLUMN_WRITE`, `FIELD_NOT_WRITABLE`        | the write sets a field that it [may not set](/api/write-lifecycle)                                                                                             | leave the field out                                                            |
| `INSERT_ONLY`                                       | a write would change or delete rows of an [append-only table](/api/append-only), or is not possible in a [time series](/adapters/mongodb-time-series#contract) | insert a new row instead                                                       |
| `OWNER_MISSING`                                     | the table has an [owner](/api/row-owner), and nobody said whose rows are meant                                                                                 | use `of(owner)`, or `ofAll()` on purpose                                       |
| `OWNER_INVALID`                                     | the owner is empty, or no value of the owner field                                                                                                             | check where the value comes from                                               |
| `OWNER_MISMATCH`                                    | a row or a change names another owner                                                                                                                          | leave the owner out                                                            |
| `DEPTH_EXCEEDED`                                    | more [related rows](/relations/nested-write-rules#levels) than allowed                                                                                         | allow it in the model                                                          |
| `CAS_EXHAUSTED`, `CAS_MISMATCH`                     | the row [changed meanwhile](/api/versioning)                                                                                                                   | read it again                                                                  |
| `DEADLOCK`, `LOCK_TIMEOUT`, `SERIALIZATION_FAILURE` | two transactions got in each other's way                                                                                                                       | [try again](/api/transactions#retrying): `isRetryableDbError(error)` is `true` |
| `SPACE_CLOSED`                                      | the `DbSpace` was [closed](/guide/connect#closing)                                                                                                             | stop your work before you close it                                             |

All codes, with their status in the REST API, are in [Errors](/http/errors).

::: tip A missing row is no error
`updateOne` and `deleteOne` do not throw when there is no such row. Look at `matchedCount` and `deletedCount`.
:::

## A unique value or a reference {#constraint-errors}

For these, each entry has a more exact code, and one entry per field of the key:

| `code` of the entry | In a                       | `params`                                                    | Meaning                                                                         |
| ------------------- | -------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `UNIQUE`            | `CONFLICT`                 | `index`: its name or `"primaryKey"`; `fields`               | the value is taken                                                              |
| `FK_MISSING`        | `FK_VIOLATION`             | `target`: the other table; `fields`                         | the row that the key names does not exist                                       |
| `FK_RESTRICT`       | `CONFLICT`, `FK_VIOLATION` | `table`, and `referencedBy`, `fields` if the database tells | other rows refer to this one, so it cannot be deleted, or its key cannot change |

So you can show the message at the right [field of a form](https://ui.atscript.dev/forms/errors):

```ts
import { isConflict } from "@atscript/db";

export function takenFields(error: unknown): string[] {
  if (!isConflict(error)) return [];
  return error.errors.filter((entry) => entry.code === "UNIQUE").map((entry) => entry.path);
}
```

- The `message` of a `UNIQUE` entry is your own if the model [has one](/api/indexes#unique-message). Such an entry has `custom: true`.
- The text of the database is in `details` of the entry. Keep it for your logs: it can contain stored values.
- `FK_MISSING` has `params.ambiguous: true` if the database did not say which of several keys failed.
- `isConflict` is also `true` for `FK_RESTRICT`, so look at the code of the entry when both can happen.

## A rule of your own in the database {#rule-violation}

A trigger or a `CHECK` that you added to the database refuses a write with `RULE_VIOLATION`:

| Database   | Refused by                                                                                                                                                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL | `CHECK`, and `RAISE EXCEPTION '…'` without an `ERRCODE`                                                                                                                                                                                      |
| MySQL      | `CHECK`, and `SIGNAL SQLSTATE '45000'`                                                                                                                                                                                                       |
| SQL Server | `CHECK`, and `THROW 50000, '…', 1` in a trigger, which also [ends the whole transaction](/adapters/mssql-transactions#ended). `RAISERROR` without `ROLLBACK TRANSACTION` also gives `RULE_VIOLATION`, but keeps the row: do not use it alone |
| SQLite     | `CHECK`, and `RAISE(ABORT, '…')`. `RAISE(ROLLBACK, …)` ends the whole transaction: do not use it                                                                                                                                             |
| MongoDB    | the [validator](https://www.mongodb.com/docs/manual/core/schema-validation/) of the collection                                                                                                                                               |

`error.message` is the text of the database, and `error.cause` is the error of the driver. For a `CHECK`, `errors[0].params.constraint` is its name.

Let a trigger raise a fixed code instead of a sentence, and turn it into a text in your code:

```sql
-- SQLite
CREATE TRIGGER orders_shipped BEFORE UPDATE ON orders
WHEN OLD.status = 'shipped'
BEGIN SELECT RAISE(ABORT, 'ORDER_SHIPPED'); END;
```

```ts
import { DbError } from "@atscript/db";

const texts: Record<string, string> = { ORDER_SHIPPED: "A shipped order cannot be changed" };

export function ruleText(error: unknown): string | undefined {
  if (!(error instanceof DbError) || error.code !== "RULE_VIOLATION") return undefined;
  return texts[error.message] ?? "The database refused this";
}
```

The REST API answers `409` without the text of the database: see [how to send your own](/http/errors#rule-violation). [Schema sync](/sync/keys-and-indexes#own-rules) does not know your triggers and `CHECK` rules, but keeps most of them.

## Paths {#paths}

| Path               | Where                                          |
| ------------------ | ---------------------------------------------- |
| `address.city`     | a field of a nested object                     |
| `customer.email`   | the related customer in an order               |
| `items.0.quantity` | the first item of a list                       |
| `[1].email`        | the second row of `insertMany` or `bulkUpdate` |
| `""`               | no single field is to blame                    |

An error from the database, such as `UNIQUE`, has only the name of the field. It does not say which row of a list it was.

## In a transaction

Catch the error outside of `withTransaction`, not inside: see [Transactions](/api/transactions#caught-errors).

## Next steps

- [Errors](/http/errors): the same errors as answers of the REST API
- [Validate Rows](/api/validation): find all mistakes before you write
- [Error codes of the validator](https://atscript.dev/packages/typescript/validation-reference#error-codes)
