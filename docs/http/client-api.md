---
outline: deep
description: All exports of @atscript/db-client - methods with their requests and results, options, error classes, helper functions and types.
---

# Client Reference

Everything that `@atscript/db-client` exports. How to use it is explained in [HTTP Client](./client).

```ts
new Client<T, W, O>(path: string, options?: ClientOptions)
```

`T` is the class of the model, `typeof Order`. `W` is the model for writes: by default the table of a [writable view](./client-types#write-model), else `T`. `O` is only for [clients of your own](./client-like#call-options).

## Options {#options}

| Option          | Type                                                                       | Default                                                |
| --------------- | -------------------------------------------------------------------------- | ------------------------------------------------------ |
| `baseUrl`       | `string`                                                                   | `""`                                                   |
| `headers`       | `Record<string, string>`, or a function that returns it or a promise of it | none                                                   |
| `fetch`         | `typeof fetch`                                                             | the global one, at the time when the client is created |
| `locale`        | `string` or `() => string \| undefined`                                    | none                                                   |
| `navigate`      | `(url: string) => void \| Promise<void>`                                   | `location.assign(url)`                                 |
| `lenientWrites` | `boolean`                                                                  | `false`                                                |
| `metaStore`     | `MetaStore \| false`                                                       | the shared store                                       |
| `metaKey`       | `string`                                                                   | the address of `/meta`                                 |
| `offline`       | `OfflineStoreLike \| false`                                                | none                                                   |

What they do is listed on [HTTP Client](./client#options).

## Methods {#methods}

Every method returns a promise, except the last three. `options` is `{ signal?: AbortSignal }`, for a read also with [`offline: false` or `offline: "only"`](./offline#per-call).

| Method                                                        | Request                                     | Result                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `query(query?, options?)`                                     | `GET /query`                                | the rows                                                                                               |
| `count({ filter }?, options?)`                                | `GET /query?…&$count`                       | `number`                                                                                               |
| `aggregate(query, options?)`                                  | `GET /query` with totals                    | the groups                                                                                             |
| `pages(query?, page = 1, size = 10, options?)`                | `GET /pages`                                | `{ data, page, itemsPerPage, pages, count }`                                                           |
| `geoSearch([lng, lat], query?, options?)`                     | `GET /geo`                                  | the rows, each with `$distance` in meters                                                              |
| `geoPages([lng, lat], query?, page = 1, size = 10, options?)` | `GET /geo`                                  | like `pages()`, with `$distance`                                                                       |
| `one(id, { controls }?, options?)`                            | `GET /one/1` or `GET /one?a=1&b=2`          | the row, or `null`                                                                                     |
| `insert(row, options?)`                                       | `POST`                                      | `{ insertedId }`                                                                                       |
| `insert(rows, options?)`                                      | `POST`                                      | `{ insertedCount, insertedIds }`                                                                       |
| … with `onConflict: "ignore"`                                 | `POST ?$onConflict=ignore`                  | one row: `{ conflict, insertedId? }`; several: also `inserted` and `conflicts`, positions in your list |
| … with `returning: true`                                      | `POST` with `Prefer: return=representation` | one row: also `row`                                                                                    |
| `update(row or rows, options?)`                               | `PATCH`                                     | `{ matchedCount, modifiedCount }`                                                                      |
| `replace(row or rows, options?)`                              | `PUT`                                       | `{ matchedCount, modifiedCount }`                                                                      |
| `remove(id, options?)`                                        | `DELETE /1` or `DELETE ?a=1&b=2`            | `{ deletedCount }`                                                                                     |
| `preflight(row or rows, mode)`                                | none, except `/meta`                        | what the write would send. `mode`: `"insert"`, `"patch"`, `"replace"`                                  |
| `getValidator()`                                              | none, except `/meta`                        | the [rules](./client-validation#validator), a `ClientValidator`                                        |
| `meta()`                                                      | `GET /meta`, once                           | [`MetaResponse`](./meta)                                                                               |
| `action(name, id?, input?)`                                   | `POST` to the address in `/meta`            | the answer of the server; nothing for a link                                                           |
| `actionOnQuery(name, target, input?)`                         | the same, with a query                      | `{ matched, processed, skipped, failed, … }`, or what the server returns                               |
| `countActionTarget(name, target)`                             | the same, as a test                         | `{ matched }`                                                                                          |
| `availableActions(id)`                                        | `GET /meta/actions/1`                       | `{ actions, disabledReasons? }`                                                                        |
| `getActionForm(name)`                                         | `GET /meta/form/ShipForm`, once             | the compiled type, or `null`                                                                           |
| `getActionFormTexts(name)`                                    | the same request                            | the translated texts of the form, or `undefined`                                                       |
| `invalidateMeta()`                                            | none                                        | nothing                                                                                                |
| `metaEtag()`                                                  | none                                        | `string \| undefined`                                                                                  |
| `metaStore` (a property)                                      | none                                        | the store, or `undefined`                                                                              |

A list in `id` is never possible, except in `action()` for several rows.

## Errors {#errors}

| Class                                     | When                                                                                                                             | Fields                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `ClientError`                             | the server answered with an error                                                                                                | `status`, `body`, `errors`                   |
| `ClientValidationError` (a `ClientError`) | the row was [refused in the client](./client-validation), or a [query target](./client-actions#query-targets) has an unknown key | `preflight: true`                            |
| `VersionMismatchError` (a `ClientError`)  | 409: the row [has another version](./concurrency)                                                                                | `currentVersion`                             |
| `ActionDisabledError` (a `ClientError`)   | 409: a [rule](./action-rules) says no                                                                                            | `action`, `id` or `ids`, `reason`, `reasons` |
| `ActionTargetError` (a `ClientError`)     | 400 or 409: a [query target](./query-targets#errors) is refused                                                                  | `code`, `action`, `matched`, `cap`           |
| `ActionNotFoundError`                     | `/meta` has no such action                                                                                                       | `action`                                     |
| `ActionUnsupportedError`                  | the client cannot run it                                                                                                         | `action`, `processor`                        |
| `TransportError`                          | no answer that can be read                                                                                                       | `method`, `url`, `cause`, `aborted`          |

The seconds of a `Retry-After` header are in [`errors[0].params.retryAfter`](./client#errors).

`body` is typed as `ServerError`. For fields of your own, write `(error as ClientError<QuotaBody>).body.limit`, with `interface QuotaBody extends ServerError`.

## Helpers {#helpers}

<a id="identifier-helpers"></a>To turn a row into an id or a text, for example for "Delete order acme/7?":

```ts
import { actionIdentifier, encodeNavigateId, formatIdentifier } from "@atscript/db-client";

const key = ["tenant", "no"]; // meta.preferredId
formatIdentifier({ no: 7, tenant: "acme/co" }, key); // "acme/co/7"
encodeNavigateId({ no: 7, tenant: "acme/co" }, key); // "acme%2Fco/7"

const action = (await orders.meta()).actions[0];
actionIdentifier(action, { id: 1, product: "Cup" }, ["id"]); // { id: 1 }
```

| Function                                                | Gives                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `formatIdentifier(row, preferredId)`                    | the key as text, in the order of `preferredId`                                                                |
| `encodeNavigateId(row, preferredId)`                    | the same for a URL                                                                                            |
| `formatIdentifierField(value)`                          | one value as text; `""` for `null` and `undefined`                                                            |
| `actionIdentifier(action, row, preferredId)`            | the key that an action takes, also for an [action of a view](./client-actions#delegated-actions)              |
| `offlineInfo(result)`                                   | `{ fetchedAt }` for a result [from the device](./offline), in milliseconds; `undefined` for one of the server |
| `bucketSeries`, `nextBucketLabel`, `bucketStartInstant` | labels of [calendar periods](/api/calendar-buckets#filling-gaps)                                              |

## Store for `/meta` {#meta-store}

| Export                                           | What it is                                                                                                                                                        |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new MetaStore({ maxEntries, unconditionalMs })` | a [store of its own](./client-meta#meta-store). Keeps 50 answers by default. `unconditionalMs` is the pause after a refused `If-None-Match`, 5 minutes by default |
| `clear()`, `size`, `candidates(key)`             | forget everything; the number of answers; the `ETag`s known for a key                                                                                             |
| `defaultMetaStore`, `clearMetaStore()`           | the store that all clients share, and how to empty it                                                                                                             |

## `@atscript/db-client/validator` {#validator}

`createClientValidator(meta, options?)` makes the `ClientValidator` of a `/meta` that you have. `new ClientValidator(type, options?)` takes a compiled type.

| Member                                  | What it does                                                      |
| --------------------------------------- | ----------------------------------------------------------------- |
| `normalize(row, mode)`                  | returns the row with [`@normalize.*`](/api/normalization) applied |
| `validate(row, mode)`                   | throws a `ClientValidationError`                                  |
| `liftCas(row, mode)`                    | turns `$cas` into the version field                               |
| `flatMap`, `navFields`, `versionColumn` | fields by path, names of the relations, name of the version field |

Options: `lenientWrites`, `versionColumn`, `metaFields` (the `fields` of `/meta`) and `messages` (texts for errors). `createClientValidator()` takes the last three from `/meta`.

## `@atscript/db-client/offline` {#offline}

`createOfflineStore(options?)` makes the store for `ClientOptions.offline`, with one method of its own: `setUser(id | null)`. See [Work Offline](./offline). `OfflineStoreLike` is what a client needs of a store, if you write your own: `read(read)` runs the request with `read.ask()`, and may give an answer when the server gives none. The optional `sent()` is called before every request, and the function that it returns gets the status of an answer from 400 up.

## Types {#types}

| Type                                                                                                                                 | What it is                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `ClientLike<T, W, O>`                                                                                                                | the methods without the class, see [Write Your Own Client](./client-like)           |
| `ClientOptions`, `TClientCallOptions`                                                                                                | options of the client and of a call                                                 |
| `OfflineStoreLike`, `OfflineRead`, `OfflineAnswer`, `OfflineInfo`                                                                    | a [store for the time without a network](#offline)                                  |
| `ReadQuery<T>`, `ReadControls<T>`, `ReadRow<T, Q>`                                                                                   | the query of a read, its controls, and a row of its result                          |
| `InsertOf<T>`, `PatchOf<T>`, `RowOf<T>`, `InsertedRow<T>`, `SingleInsertOf<T>`                                                       | what the [writes take](./client-types#rows-to-write), and the `row` of `returning`  |
| `WriteOf<T>`, `IdOf<T>`, `OwnOf<T>`, `NavOf<T>`, `DataOf<T>`                                                                         | the model for writes, the type of the key, the fields by path, the relations, a row |
| `MetaResponse`, `FieldMeta`, `RelationInfo`, `SearchIndexInfo`, `PageResult<T>`                                                      | answers of the server                                                               |
| `ServerError`, `ActionDisabledErrorBody`, `ActionTargetErrorBody`, `VersionMismatchErrorBody`                                        | bodies of errors                                                                    |
| `TDbActionInfo`, `TDbAvailableActions`, `TDbActionTargetSummary`, `TDbQueryTarget<T>`                                                | actions                                                                             |
| `TCrudPermissions`, `TCrudOp`                                                                                                        | `crud` in `/meta`                                                                   |
| `TDbInsertResult`, `TDbInsertManyResult`, `TDbInsertIgnoreResult`, `TDbInsertManyIgnoreResult`, `TDbUpdateResult`, `TDbDeleteResult` | results of the writes                                                               |
| `TDbSnippetPart`                                                                                                                     | a part of a [search snippet](/search/snippets)                                      |
| `Uniquery`, `UniqueryControls`, `FilterExpr`, `ValidControls`                                                                        | queries                                                                             |
| `AggregateQuery`, `AggregateResult`, `AggregateRows`, `NestedAggregateQuery`, `NestedAggregateResult`, …                             | [totals](/api/aggregate-reference#types), the same as on the server                 |

## Next steps

- [HTTP Client](./client)
- [Endpoints](./crud)
