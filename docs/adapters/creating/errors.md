---
description: "Turn the errors of your database into a DbError: duplicate keys, foreign keys, deadlocks, missing features and a store that does not answer."
---

# Errors

Users of the library handle one class of error, [`DbError`](/api/db-errors), whatever the database is. Your adapter recognizes the errors of its driver and turns them into this class. Schema sync and the REST API depend on the codes too.

This function does it for the SQLite driver of Node:

```ts
// src/errors.ts
import { constraintViolation, DbError } from "@atscript/db";

export function asDbError(error: unknown): unknown {
  const { errcode, message } = error as Error & { errcode?: number };
  if (errcode === undefined) return error;
  if (message.startsWith("FOREIGN KEY")) return constraintViolation("FK_VIOLATION", {}, message);
  if (errcode === 1555 || errcode === 2067) {
    const names = message.split(": ")[1]?.split(", ") ?? [];
    const columns = names.map((name) => name.slice(name.indexOf(".") + 1));
    return constraintViolation("CONFLICT", { columns }, message);
  }
  if ((errcode & 0xff) === 5) {
    const entry = { path: "", message: "The database is locked by another connection" };
    return new DbError("LOCK_TIMEOUT", [entry], undefined, { cause: error });
  }
  return error;
}
```

Call it around **every** statement: `catch (error) { throw asDbError(error); }`. An error that you do not know stays as it is. The REST API then answers 500.

## Unique values and foreign keys {#constraints}

`constraintViolation(code, hint, text)` creates the error. You give it what the database tells you, with the names of the columns. The table finds the fields of the model and writes the message for the user:

```ts
throw constraintViolation(
  "CONFLICT",
  { columns: ["email"] },
  "UNIQUE constraint failed: customers.email",
);
```

```ts
DbError {
  code: 'CONFLICT',
  errors: [
    {
      path: 'email',
      message: 'Value must be unique',
      code: 'UNIQUE',
      params: { index: 'email', fields: [ 'email' ] },
      details: 'UNIQUE constraint failed: customers.email'
    }
  ]
}
```

If the index has [a text of its own](/api/indexes#unique-message) in the model, the table uses that as the message.

| `code`         | Use it for                                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------------- |
| `CONFLICT`     | a duplicate key or unique value                                                                                      |
| `FK_VIOLATION` | a foreign key without a target, or a delete that other rows forbid. The table turns the second one into a `CONFLICT` |

All properties of `hint` are optional. Fill in what you know:

| Property       | Meaning                                              |
| -------------- | ---------------------------------------------------- |
| `columns`      | the columns that violate the rule                    |
| `name`         | the name of the index or foreign key in the database |
| `primaryKey`   | `true` if it is the primary key                      |
| `restrict`     | `true` if other rows still refer to this one         |
| `referencedBy` | the table with those rows                            |

- **With an empty `hint`** the user learns less. For a foreign key, the error lists all foreign keys of the table and says `ambiguous: true`.
- **The third argument** ends up in `details`. The REST API never sends it.

::: warning A duplicate key must be a `CONFLICT`
When two processes of an app start at the same time, both try to insert the same row, the lock of [schema sync](/sync/at-startup#several-instances). The one that receives `CONFLICT` waits. With any other error, its start fails.
:::

## Errors that can be repeated {#retryable}

Three codes tell the user that the same transaction can succeed when it is [tried again](/api/transactions#retrying):

| Code                    | When                                                                    |
| ----------------------- | ----------------------------------------------------------------------- |
| `DEADLOCK`              | two transactions waited for each other, and the database ended this one |
| `LOCK_TIMEOUT`          | a lock was not free in time                                             |
| `SERIALIZATION_FAILURE` | another transaction changed what this one has read                      |

They can come from any statement: a write, a read, the creation of an index, and also [`COMMIT`](./transactions#begin-commit-rollback). Keep the error of the driver in `cause`.

## What your database cannot do {#not-supported}

For most features, a method such as `supportsReadLocks()` answers, and the table refuses the call before it reaches you. If only some calls are impossible, throw it yourself:

```ts
throw new DbError("NOT_SUPPORTED", [
  { path: "status", message: "This service cannot filter with $regex" },
]);
```

The REST API answers 400. After a plain `Error` it answers 500, which looks like a fault of the server. Never leave out a part of the call without a word: a filter that you ignore returns rows that nobody may see.

## A store that does not answer {#store-failures}

If your adapter calls a service, the service itself can fail. Three codes say so:

| Code              | When                                                                                    | REST API |
| ----------------- | --------------------------------------------------------------------------------------- | -------- |
| `STORE_FAILED`    | it cannot be reached, reports an error of its own, or refuses the login of your adapter | 502      |
| `STORE_TIMEOUT`   | no answer in time. A write may have happened all the same                               | 504      |
| `STORE_THROTTLED` | too many requests. `params.retryAfter`, in seconds, becomes the header `Retry-After`    | 429      |

```ts
// src/send.ts
import { DbError, type DbErrorCode } from "@atscript/db";

function failed(code: DbErrorCode, message: string, cause: unknown, retryAfter?: number) {
  const params = retryAfter ? { retryAfter } : undefined;
  return new DbError(code, [{ path: "", message, params }], undefined, { cause });
}

export async function send(url: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    const code = (error as Error).name === "TimeoutError" ? "STORE_TIMEOUT" : "STORE_FAILED";
    throw failed(code, "The data store did not answer", error);
  }
  if (res.status === 429) {
    const wait = Number(res.headers.get("retry-after"));
    throw failed("STORE_THROTTLED", "The data store is busy", await res.text(), wait || undefined);
  }
  if (res.status >= 500 || res.status === 401 || res.status === 403) {
    throw failed("STORE_FAILED", "The data store failed to answer", await res.text());
  }
  return res;
}
```

- **Keep the message general, as it reaches the client of the REST API.** The text, the URL and the status of the service belong in `cause`. The REST API writes `cause` to the log and never sends it.
- **An answer about the data is no failure.** A duplicate key is still a `CONFLICT`, and a feature that the service lacks is `NOT_SUPPORTED`.
- These codes are not `retryable`: nobody knows whether another try helps.

## Other errors with a function of their own

| Function                                     | Use it when                                                                                    | Code of the error       | REST API |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------- | -------- |
| `bucketTimeZoneUnavailable(message)`         | the database does not know the time zone of a [calendar bucket](./aggregates#calendar-buckets) | `BUCKET_TZ_UNAVAILABLE` | 501      |
| `ruleViolation(message, cause, constraint?)` | a trigger or `CHECK` of the database refused the write. `message` goes to the log only         | `RULE_VIOLATION`        | 409      |
| `unknownWithRelation(name)`                  | [your own loader](./relations#native-relations) does not know a relation                       | `INVALID_QUERY`         | 400      |

## Next steps

- [Handle Errors](/api/db-errors), as the user sees them
- [Transactions and Locks](./transactions)
- [Writes](./writes)
