---
outline: deep
description: The body of an action request, how to name rows by their keys, and every answer - success, wrong ids, missing rows and disabled actions.
---

# Requests and Answers of an Action

Every [action](./actions) is a `POST` with a JSON object. No other format is accepted:

```json
{
  "ids": { "id": 1 },
  "input": { "note": "Leave it at the door" }
}
```

| Key     | When                                                                                           | What it is                                        |
| ------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `ids`   | the action is for one row                                                                      | an object: the key of the row                     |
|         | the action is for several rows                                                                 | **a list** of such objects, also for a single row |
| `input` | the action has a [form](./action-forms)                                                        | the answers of the user                           |
| `query` | instead of `ids`, when the action can run on [every matching row](./query-targets#the-request) | which rows                                        |

An action for the whole table without a form needs no body.

## Name a row {#identifier-shape}

An object in `ids` has exactly the fields of the primary key, or of one unique index:

```json
{ "ids": { "id": 1 } }
{ "ids": { "email": "ada@example.com" } }
{ "ids": { "orderId": 1, "productId": 7 } }
{ "ids": [{ "id": 1 }, { "email": "bob@example.com" }] }
```

- One more or one less field is a `400`. Never send the bare value (`{ "ids": 1 }`).
- The names are those of the model. The types must be right: `"1"` is refused for a number. Only simple values are allowed.
- The rows of a list may be named in different ways.
- A unique index with a [hidden field](./field-access) cannot be used.
- A list can have at most 1,000 entries. The option [`maxIds`](./action-reference#options) changes that. An empty list is allowed.

### The key to prefer {#preferred-id}

`preferredId` in [`/meta`](./meta) names the fields that a client should use. This is the primary key, unless the model [chooses a unique index](/api/row-ids):

```atscript
@db.table 'products'
@db.table.preferredId.uniqueIndex 'by_sku'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'by_sku'
    sku: string

    name: string
}
```

Every row of a read has these fields, even if the client did not select them. For a view without a key the list is empty.

## Answers

| Status       | When                                                                                                                                                      | `code`                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `201`        | it worked. The body is what the method returns; if that is nothing, the status is `204`                                                                   |                                                        |
| `400`        | the ids are wrong                                                                                                                                         | `INVALID_QUERY`                                        |
| `400`        | the [form](./action-forms) is wrong                                                                                                                       | on the entries, for example `TYPE`                     |
| `404`        | an action for one row: there is [no such row for this caller](./action-access)                                                                            | `NOT_FOUND`                                            |
| `409`        | the action is [disabled](./action-rules) for the row. An action for several rows also answers this when a row is missing                                  | `ACTION_DISABLED`, or none if there is a reason        |
| `400`, `409` | a [query target](./query-targets#errors) is wrong, or matches other rows than expected                                                                    | `TARGET_INVALID`, `TARGET_TOO_LARGE`, `TARGET_CHANGED` |
| `500`        | the server is set up wrong: [a controller without a table](./action-reference#bound-table-requirement), or a rule that does not return one answer per row | `ACTION_TABLE_NOT_BOUND`, or none                      |

Errors of your own guards and of the method itself come as they are.

### Wrong ids

```json
{
  "message": "Identifier fields must exactly match one of: [id], [email]",
  "statusCode": 400,
  "code": "INVALID_QUERY",
  "errors": [
    {
      "path": "",
      "message": "Identifier fields must exactly match one of: [id], [email]",
      "code": "INVALID_QUERY"
    }
  ],
  "error": "Bad Request"
}
```

### Disabled {#action-disabled-error}

An action for one row, with a [reason](./action-rules#disabled-reasons):

```json
{
  "name": "ActionDisabledError",
  "message": "Already shipped",
  "statusCode": 409,
  "action": "ship",
  "id": { "id": 1 },
  "reason": "Already shipped",
  "error": "Conflict"
}
```

For several rows, `ids` lists all rows that were refused, and `reasons` has the reason for each, in the same order. `null` means no reason, or no such row:

```json
{
  "name": "ActionDisabledError",
  "message": "Action \"cancel\" is disabled for 2 of the selected rows: Already shipped",
  "statusCode": 409,
  "action": "cancel",
  "ids": [{ "id": 1 }, { "id": 99 }],
  "reasons": ["Already shipped", null],
  "error": "Conflict"
}
```

- Recognize it by `name`. The code `ACTION_DISABLED` is there only when no row has a reason, because a [translator](./i18n) replaces the message of an answer with a code.
- `reason` is there when all rows have the same one. The `message` then is this reason.
- The ids are those that the client sent, also when they were [renamed](./old-ids).

The [HTTP client](./client-actions) throws `ActionDisabledError` with these fields.

## Next steps

- [Ask for Input](./action-forms)
- [Allow an Action by the State of a Row](./action-rules)
- [Errors](./errors): the errors of all requests
