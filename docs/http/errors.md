---
outline: deep
description: The body of an error answer, every status and code of the REST API, and how your own endpoints answer the same way.
---

# Errors

A refused request answers with a status and a JSON body, with one entry per problem:

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"product": 1, "quantity": 0, "customerId": 1}'
```

```json
{
  "message": "product: Expected string, got number",
  "statusCode": 400,
  "errors": [
    {
      "path": "product",
      "message": "Expected string, got number",
      "code": "TYPE",
      "params": { "expected": "string", "actual": "number" }
    },
    {
      "path": "quantity",
      "message": "Expected minimum 1, got 0",
      "code": "MIN",
      "params": { "min": 1, "actual": 0 }
    }
  ],
  "error": "Bad Request"
}
```

| Key              | What it is                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errors`         | one entry per problem. `path` is the field: `product`, `address.city`, or `[1].quantity` in a list of rows. It is empty when no single field is to blame |
| `code`, `params` | what is wrong, for your program. They stand on an entry, on the whole body, or on both                                                                   |
| `message`        | the text for people. It may change, and it is [translated](./i18n)                                                                                       |
| `error`          | the name of the status, always. Do not test it                                                                                                           |

**Decide by `statusCode` and `code`, never by `message`.** A body refused by the rules of the model lists at most ten problems, and has codes only on its entries.

[Errors of Moost](https://moost.org/webapp/errors#the-body) itself have only `message`, `statusCode` and `error`: a body that is no valid JSON, a path that does not exist, an `HttpError` of your own.

The [HTTP client](./client) throws these answers as errors with the same keys.

## By status

| Status   | When                                                                                                         | Codes                                                                                                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400      | the request is wrong: a value, a field, a parameter                                                          | [codes of the validator](https://atscript.dev/packages/typescript/validation-reference#error-codes), [requests](#request-error-codes), [writes](#db-validator-codes), [database](#db-error-codes) |
| 403      | the action is not allowed; also what your own checks throw                                                   | `ACTION_FORBIDDEN`                                                                                                                                                                                |
| 404      | no such row, form or action, see [below](#not-found)                                                         | `NOT_FOUND`                                                                                                                                                                                       |
| 409      | the data says no: a value is taken, the row changed meanwhile, other rows refer to it, an action is disabled | `CONFLICT`, `RULE_VIOLATION`, `VERSION_MISMATCH`, `CAS_MISMATCH`, `CAS_EXHAUSTED`, `ACTION_DISABLED`, `TARGET_CHANGED`                                                                            |
| 429      | the store refuses more calls. `Retry-After` when it names a time                                             | `STORE_THROTTLED`                                                                                                                                                                                 |
| 500      | a fault of the server: set-up, stored data, your code                                                        | `SCHEMA_MISMATCH`, `ENC_…`, `ISOLATION_MISMATCH`, `ACTION_TABLE_NOT_BOUND`                                                                                                                        |
| 501      | this database cannot do it                                                                                   | `LOCK_NOT_SUPPORTED`, `ISOLATION_NOT_SUPPORTED`, `BUCKET_TZ_UNAVAILABLE`                                                                                                                          |
| 502, 504 | the store behind the adapter failed, or did not answer in time                                               | `STORE_FAILED`, `STORE_TIMEOUT`                                                                                                                                                                   |
| 503      | busy, or shutting down. The same request may work a moment later                                             | `DEADLOCK`, `LOCK_TIMEOUT`, `SERIALIZATION_FAILURE`, `TX_WAIT_TIMEOUT`, `SPACE_CLOSED`                                                                                                            |

The server logs each of its 5xx answers with the cause, and each `RULE_VIOLATION`, under the name `moost-db`. What the database said is only in that log, never in the answer.

## Not found {#not-found}

```json
{ "message": "Not found", "code": "NOT_FOUND", "statusCode": 404, "error": "Not Found" }
```

A row that does not exist and a row that the caller may not see give the same answer, so nobody can find out which ids exist.

A `404` **without** a code and with the message `Resource Not Found` means that the path itself does not exist. Often it is a slash too many: `/orders/` instead of `/orders`.

## A value is taken, or a reference is broken

The database checks unique fields and foreign keys. Such an answer has the code of the error on the body, and a more exact code with the fields on each entry:

```json
{
  "message": "Value must be unique",
  "statusCode": 409,
  "code": "CONFLICT",
  "errors": [
    {
      "path": "email",
      "message": "Value must be unique",
      "code": "UNIQUE",
      "params": { "index": "email", "fields": ["email"] }
    }
  ],
  "error": "Conflict"
}
```

| Request                                                                  | Status | Code           | Code of the entry |
| ------------------------------------------------------------------------ | ------ | -------------- | ----------------- |
| a unique value is taken; a key of several fields has one entry per field | 409    | `CONFLICT`     | `UNIQUE`          |
| delete a customer who still has orders                                   | 409    | `CONFLICT`     | `FK_RESTRICT`     |
| an order for a customer who does not exist                               | 400    | `FK_VIOLATION` | `FK_MISSING`      |

To tell the user more than `Value must be unique`, write [your own text](/api/indexes#unique-message) in the model. It is then the `message` of the entry and of the body, and the entry has `custom: true`.

The `params` are what the database reports, so some may be missing. How to handle these errors in your own code is in [Handle Errors](/api/db-errors).

## A trigger or `CHECK` refuses the write {#rule-violation}

The answer is a `409` with the code `RULE_VIOLATION` and the text `A rule of the database refused the write`. It never contains [the text of the database](/api/db-errors#rule-violation), because that can name tables and values. The log has it.

To tell the user more, let the trigger raise a fixed code, and answer it with an [interceptor](https://moost.org/moost/interceptor-hooks#give-all-errors-one-format) at the controller:

```ts
import { DbError } from "@atscript/db";
import { AsDbController, TableController } from "@atscript/moost-db";
import { HttpError } from "@moostjs/event-http";
import { defineErrorInterceptor, Intercept } from "moost";
import { Order } from "./shop.as";

const shipped = defineErrorInterceptor((error, reply) => {
  if (error instanceof DbError && error.message === "ORDER_SHIPPED") {
    reply(new HttpError(409, "A shipped order cannot be changed"));
  }
});

@Intercept(shipped)
@TableController(Order, "orders")
export class OrdersController extends AsDbController<typeof Order> {}
```

## Answer like this from your own code

### In your own endpoint {#own-endpoints}

A method of your own that writes to a table needs `@UseValidationErrorTransform()`, on the class or on the method. Without it a refused write is a `500`:

```ts
import { UseValidationErrorTransform } from "@atscript/moost-db";
import { Body, Patch } from "@moostjs/event-http";
import { Controller, Param } from "moost";
import { orders } from "./db"; // db.getTable(Order)

@UseValidationErrorTransform()
@Controller("order-quantity")
export class OrderQuantityController {
  @Patch(":id")
  set(@Param("id") id: string, @Body() body: { quantity: number }) {
    return orders.updateOne({ id: Number(id), quantity: body.quantity });
  }
}
```

The controllers of `@atscript/moost-db` have it already, also for the methods that you add to them.

### Refuse a request yourself {#own-refusals}

| Throw                                                            | Answer                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------------------- |
| `badRequest(path, message, code, { params })`                    | 400 with your code, on the body and on the entry            |
| `unknownFieldError(path)`, `unknownRelationError(name, visible)` | the same 400 as for a field or relation that does not exist |
| `notFoundError()`                                                | the same 404 as for a missing row                           |
| `versionMismatchError(currentVersion)`                           | the 409 of a [version check](./concurrency)                 |
| `errorEnvelope(status, message, entries, code)`                  | this body with another status                               |
| `new HttpError(403, "…")` from `@moostjs/event-http`             | a plain error without a code                                |

The first five come from `@atscript/moost-db`:

```ts
import { badRequest } from "@atscript/moost-db";
import { registerMessages } from "moost";

registerMessages({ QUOTA_EXCEEDED: "You can have at most {max} open orders" });

throw badRequest("", "You can have at most 5 open orders", "QUOTA_EXCEEDED", {
  params: { max: 5 },
});
```

`registerMessages()` is only needed for [translations](./i18n).

A text that you return from `validateControls` or `validateInsights` becomes a `400` with that text. Its entry has the code `INVALID_QUERY` and `"custom": true`, and the body has no code.

## All codes

The text is the English template of the code. The `message` of an answer is often longer: it names the table, or tells what to change in the model. Codes of plain validation, such as `MIN` and `TYPE`, are in the [Validator Reference](https://atscript.dev/packages/typescript/validation-reference#error-codes).

### Requests {#request-error-codes}

`MOOST_DB_MESSAGES` from `@atscript/moost-db`. Unless the table says otherwise, the status is 400, and the code stands on the body and on the entry.

| Code                           | Params                      | Text                                                                                                |
| ------------------------------ | --------------------------- | --------------------------------------------------------------------------------------------------- |
| `UNKNOWN_FIELD`                | `field`                     | Unknown field "{field}"                                                                             |
| `UNKNOWN_RELATION`             | `relation`                  | Unknown relation "{relation}"                                                                       |
| `NOT_A_RELATION`               | `field`                     | "{field}" is not a relation                                                                         |
| `NAVIGATION_PATH`              | `field`, `op`               | "{field}" is a navigation property — load it with $with                                             |
| `FIELD_NOT_PERMITTED`          | `field`, `op`               | Field "{field}" is not permitted here                                                               |
| `FIELD_HOST_COMPUTED`          | `field`, `op`               | Field "{field}" is computed by the host after the read                                              |
| `FIELD_NESTED_OBJECT`          | `field`, `op`               | "{field}" is a nested object — use one of its fields                                                |
| `FIELD_IN_JSON`                | `field`, `column`, `op`     | "{field}" is inside JSON-stored field "{column}"                                                    |
| `FIELD_ENCRYPTED`              | `field`, `op`               | Field "{field}" is encrypted                                                                        |
| `FIELD_WRITE_ONLY`             | `field`, `op`               | Field "{field}" is write-only                                                                       |
| `FIELD_OP_UNREADABLE`          | `field`                     | $inc, $dec and $mul are not permitted on "{field}": it has a limit and cannot be read               |
| `RELATION_NOT_FILTERABLE`      | `relation`                  | Filtering by related "{relation}" rows is not permitted                                             |
| `EXPECTED_OBJECT`              | —                           | Expected an object                                                                                  |
| `NOT_SUPPORTED`                | —                           | Not supported by this data source                                                                   |
| `INSERT_ONLY`                  | —                           | Rows of this data source cannot be changed like this                                                |
| `INVALID_QUERY`                | —                           | Invalid query                                                                                       |
| `NOT_FOUND` (404)              | —                           | Not found                                                                                           |
| `VERSION_MISMATCH` (409)       | `currentVersion`            | The record was changed by someone else                                                              |
| `ACTION_FORBIDDEN` (403)       | `action`                    | Action "{action}" is not allowed                                                                    |
| `ACTION_DISABLED` (409)        | `action`                    | Action "{action}" is disabled                                                                       |
| `ACTION_TABLE_NOT_BOUND` (500) | —                           | Internal server error                                                                               |
| `TARGET_INVALID`               | —                           | The query cannot select the rows of this action                                                     |
| `TARGET_TOO_LARGE`             | —                           | The query matches too many rows                                                                     |
| `TARGET_CHANGED` (409)         | —                           | The query now matches a different number of rows                                                    |
| `ISOLATION_MISMATCH` (500)     | `requested`, `open`, `join` | The open transaction does not satisfy isolation "{requested}" — set the level on the outermost call |
| `SCHEMA_MISMATCH` (500)        | —                           | The stored data does not match this data source                                                     |
| `STORE_FAILED` (502)           | —                           | The data store failed to answer                                                                     |
| `STORE_TIMEOUT` (504)          | —                           | The data store did not answer in time                                                               |
| `STORE_THROTTLED` (429)        | —                           | The data store is busy — try again later                                                            |

- `INSERT_ONLY` is a write that an [append-only table](/api/append-only) or a [time series](/adapters/mongodb-time-series#http) does not take. The message names the rule.
- `INVALID_QUERY` is every other mistake in a request: a URL that cannot be parsed, an unknown parameter, a value of the wrong type, a write without its key.
- `op` is the place of the field: `filter`, `sort`, `select`, `groupBy`, `having`, `aggregate`, `bucket`, and `groupedSelect` for a host-computed field in the `$select` of totals.
- A field that is hidden from the caller answers `UNKNOWN_FIELD`, like one that does not exist.
- The entry of `STORE_THROTTLED` may carry `params.retryAfter`, in seconds.
- `ACTION_DISABLED`, `ACTION_TABLE_NOT_BOUND` and the `TARGET_…` codes are answers of [actions](./action-requests). These bodies have no `errors`. A disabled action that gives a reason has the reason as its `message` and no code.

### Writes {#db-validator-codes}

`DB_VALIDATOR_MESSAGES` from `@atscript/db`. The status is 400, and the code stands on the entry.

| Code                      | Params                 | Text                                                                                                         |
| ------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GEO_POINT_SHAPE`         | —                      | Expected a [lng, lat] tuple of two finite numbers (GeoJSON order)                                            |
| `GEO_LONGITUDE_RANGE`     | `value`                | Longitude {value} out of range [-180, 180] (geo points are [lng, lat])                                       |
| `GEO_LATITUDE_RANGE`      | `value`                | Latitude {value} out of range [-90, 90] (geo points are [lng, lat])                                          |
| `VECTOR_LENGTH`           | `expected`, `actual`   | Expected a vector of {expected} numbers, got {actual}                                                        |
| `FIELD_OP_ON_DERIVED`     | —                      | Field operations ($inc/$dec/$mul) are not allowed on a @db.column.derived field — …                          |
| `FIELD_OP_CONTEXT`        | —                      | Field operations ($inc/$dec/$mul) are not supported inside @db.json fields, array items, or nested objects … |
| `ARRAY_OP_ON_JSON`        | —                      | Array patch operators are not supported on a @db.json or @db.encrypted field — send the whole array          |
| `FIELD_OP_NOT_NUMERIC`    | —                      | Field operations ($inc/$dec/$mul) can only be applied to numeric fields                                      |
| `FIELD_OP_NOT_FINITE`     | `operand` (a text)     | Field operation operand must be a finite number, got {operand}                                               |
| `FIELD_OP_NOT_INTEGER`    | `operand`              | Field operation operand must be an integer for an integer field, got {operand}                               |
| `FIELD_OP_MIN`            | `min`                  | The result must be at least {min}                                                                            |
| `FIELD_OP_MAX`            | `max`                  | The result must be at most {max}                                                                             |
| `FIELD_OP_EXCLUSIVE_MIN`  | `min`                  | The result must be greater than {min}                                                                        |
| `FIELD_OP_EXCLUSIVE_MAX`  | `max`                  | The result must be less than {max}                                                                           |
| `NAV_NULL`                | `field`                | Cannot process null navigation property '{field}'                                                            |
| `NAV_STORE_WRITE`         | `field`                | Navigation property '{field}' is read from the store and cannot be written                                   |
| `NAV_PATCH_PLAIN_VALUE`   | `relation`, `field`    | Cannot patch {relation} relation '{field}' with a plain value — use patch operators (…)                      |
| `NAV_PATCH_NOT_ARRAY`     | `field`                | Cannot use patch operators on non-array relation '{field}'                                                   |
| `PATCH_UNKNOWN_OPERATOR`  | `operators` (a list)   | Unknown patch operator(s): {operators}. Allowed: $replace, $insert, $upsert, $update, $remove                |
| `PATCH_OPERAND_NOT_ARRAY` | `op`                   | {op} must be an array                                                                                        |
| `PATCH_ITEM_NOT_OBJECT`   | `op`, `index`          | {op}[{index}]: expected object                                                                               |
| `PATCH_KEY_REQUIRED`      | `op`, `index`, `field` | {op}[{index}]: key field '{field}' is required                                                               |
| `PATCH_FIELD_REQUIRED`    | `op`, `index`, `field` | {op}[{index}]: field '{field}' is required (replace strategy)                                                |

### Database {#db-error-codes}

`DB_ERROR_MESSAGES` from `@atscript/db`. These are the codes of a `DbError`. They stand on the body, without `params`:

| Code                           | Status | Text                                                                        |
| ------------------------------ | ------ | --------------------------------------------------------------------------- |
| `CONFLICT`                     | 409    | The write conflicts with the stored data                                    |
| `RULE_VIOLATION`               | 409    | A rule of the database refused the write                                    |
| `FK_VIOLATION`                 | 400    | The write breaks a reference between records                                |
| `CASCADE_CYCLE`                | 400    | The delete cascades through too many levels                                 |
| `DEPTH_EXCEEDED`               | 400    | The nested data is too deep                                                 |
| `VERSION_COLUMN_WRITE`         | 400    | The version of a record cannot be written directly                          |
| `FIELD_NOT_WRITABLE`           | 400    | The field cannot be set by this write                                       |
| `OWNER_MISMATCH`               | 400    | The record belongs to another owner                                         |
| `OWNER_MISSING`                | 500    | The owner of the data is not known                                          |
| `OWNER_INVALID`                | 500    | The owner of the data is not valid                                          |
| `ON_CONFLICT_NOT_SUPPORTED`    | 400    | Skipping existing records is not supported by this adapter                  |
| `CAS_MISMATCH`                 | 409    | Some of the records were changed or removed by someone else                 |
| `CAS_EXHAUSTED`                | 409    | The record kept changing during the write                                   |
| `DEADLOCK`                     | 503    | The data is being changed by someone else — try again                       |
| `LOCK_TIMEOUT`                 | 503    | The data is locked by someone else — try again                              |
| `SERIALIZATION_FAILURE`        | 503    | The data was changed by someone else meanwhile — try again                  |
| `TX_WAIT_TIMEOUT`              | 503    | The database is busy — try again later                                      |
| `SPACE_CLOSED`                 | 503    | The DbSpace is closed; table and view handles can no longer be used         |
| `LOCK_NOT_SUPPORTED`           | 501    | Locking reads are not supported by this adapter                             |
| `ISOLATION_NOT_SUPPORTED`      | 501    | The isolation level is not supported by this adapter                        |
| `ENC_CONFIG_MISSING`           | 500    | Encryption is not configured                                                |
| `ENC_KEY_INVALID`              | 500    | The encryption key is not valid                                             |
| `ENC_NOT_ENCRYPTED`            | 500    | A stored value is not encrypted                                             |
| `ENC_DECRYPT_FAILED`           | 500    | A stored value could not be decrypted                                       |
| `ENC_FIELD_FILTER`             | 400    | Cannot filter by an encrypted field                                         |
| `ENC_FIELD_SORT`               | 400    | Cannot sort by an encrypted field                                           |
| `ENC_FIELD_AGG`                | 400    | Cannot group or aggregate an encrypted field                                |
| `ENC_FIELD_PATCH_OP`           | 400    | Patch operators are not allowed on an encrypted field                       |
| `GEO_INDEX_MISSING`            | 400    | No geo index available                                                      |
| `GEO_NOT_SUPPORTED`            | 400    | Geo search not supported by this adapter                                    |
| `FILTER_TYPE_MISMATCH`         | 400    | The filter does not fit the type of the field                               |
| `REL_FILTER_NOT_SUPPORTED`     | 400    | Filtering by related records is not supported here                          |
| `BUCKET_NOT_SUPPORTED`         | 400    | Calendar buckets are not supported by this adapter                          |
| `BUCKET_TZ_UNAVAILABLE`        | 501    | The time zone is not available in the database                              |
| `AGG_FN_NOT_SUPPORTED`         | 400    | The aggregate function is not supported by this adapter                     |
| `AGG_EXPR_NOT_SUPPORTED`       | 400    | Aggregate expressions are not supported by this adapter                     |
| `AGG_WHERE_NOT_SUPPORTED`      | 400    | Conditional aggregates are not supported by this adapter                    |
| `AGG_FIELD_LIST_NOT_SUPPORTED` | 400    | countDistinct over several fields is not supported by this adapter          |
| `AGG_SEARCH_NOT_SUPPORTED`     | 400    | Totals of the rows found by a text search are not supported by this adapter |
| `AGG_NESTED_NOT_SUPPORTED`     | 400    | Two-level aggregates ($from) are not supported by this adapter              |

A `FIELD_NOT_WRITABLE` entry has the same code, with `params` `{ field, write }`; `write` is `insert` or `update`.

The three `OWNER_` codes belong to a table with an [owner](/api/row-owner). The two with `500` are mistakes in your server: the log names the table.

These more exact codes stand on the entries:

| Code of an entry              | Params                            | Text                                                 |
| ----------------------------- | --------------------------------- | ---------------------------------------------------- |
| `UNIQUE`                      | `index`, `fields`                 | Value must be unique                                 |
| `FK_MISSING`                  | `fields`, `target`                | References a non-existent record                     |
| `FK_RESTRICT`                 | `table`, `referencedBy`, `fields` | Records of "{table}" are referenced by other records |
| `AGG_ALIAS_COLLISION`         | —                                 | Two result columns have the same name                |
| `AGG_NESTED_DEPTH`            | —                                 | A query has two levels at most                       |
| `AGG_NESTED_CONTROL`          | —                                 | The control is not valid at this level of the query  |
| `AGG_NESTED_UNGROUPED`        | —                                 | The inner level ($from) needs a non-empty $groupBy   |
| `AGG_NESTED_DUPLICATE_COLUMN` | —                                 | Two columns of one level have the same name          |
| `AGG_NESTED_UNKNOWN_COLUMN`   | —                                 | The column does not exist at this level of the query |
| `AGG_NESTED_NOT_NUMERIC`      | —                                 | The column does not hold numbers                     |

Of `UNIQUE`, `FK_MISSING` and `FK_RESTRICT`, only `table` is always there. An entry without a code repeats the problem as a text only.
