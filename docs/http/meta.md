---
description: What /meta tells a user interface about a table - fields, labels, what can be sorted, filtered, written and run - and how to cache it.
---

# Read `/meta`

`GET /orders/meta` describes the table, so that a user interface can build itself: the columns of a table, the inputs of a form, the buttons. When the model changes, the interface follows.

[Atscript UI](https://ui.atscript.dev/tables/hello-world) does this for you. You need this page when you build an interface yourself. For a program in another language, the exact rules are in [The `/meta` Contract](./meta-contract).

```json
{
  "primaryKeys": ["id"],
  "fields": {
    "id": {
      "sortable": true,
      "filterable": true,
      "indexed": true,
      "groupable": true,
      "numeric": true
    },
    "product": { "sortable": true, "filterable": true, "groupable": true }
  },
  "relations": [{ "name": "customer", "direction": "to", "isArray": false }],
  "crud": { "query": ["filter", "skip", "limit", "…"], "insert": ["onConflict"], "update": [] },
  "actions": [],
  "type": { "…": "the model" }
}
```

This is shortened: the answer has more keys, fields and controls. The table below lists them all.

## Build the columns of a table

`fields` tells what a request may do with a field. `type` is the model with its labels and rules; `deserializeAnnotatedType()` makes the same object of it that your server imports from the `.as` file:

```ts
import { Client } from "@atscript/db-client";
import {
  deserializeAnnotatedType,
  type TAtscriptAnnotatedType,
  type TAtscriptTypeObject,
} from "@atscript/typescript/utils";

const orders = new Client("http://localhost:3000/orders");
const meta = await orders.meta();
const type = deserializeAnnotatedType(meta.type) as TAtscriptAnnotatedType<TAtscriptTypeObject>;

const columns = Object.entries(meta.fields).map(([name, field]) => ({
  name,
  label: type.type.props.get(name)?.metadata.get("meta.label") ?? name,
  sortable: field.sortable,
}));
// columns[1]: { name: "product", label: "Product", sortable: true }
```

A field of a nested object is named with a dot in `fields`, such as `address.city`.

## What is in it

| Key                                                                                                                      | Use it to                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                                                                                                                   | show labels, build forms, check input before you send it. Table and column names of the database are not in it                        |
| `fields`                                                                                                                 | know what is allowed per field, see [below](#fields)                                                                                  |
| `primaryKeys`, `preferredId`                                                                                             | name a row in a request. `preferredId` is the key to prefer                                                                           |
| `versionColumn`                                                                                                          | send the [version](./concurrency) back. Missing on a table without one                                                                |
| `relations`                                                                                                              | offer related rows for [`$with`](./advanced). `filterable: true`: you can also [filter by them](./query-syntax#relational-predicates) |
| `crud`                                                                                                                   | show only the buttons that work, see [below](#crud)                                                                                   |
| `actions`                                                                                                                | show the [actions](./actions) of the table                                                                                            |
| `searchable`, `vectorSearchable`, `geoSearchable`, `searchIndexes`                                                       | show a search box: `$search`, `$vector` and `/geo` work                                                                               |
| `nullsPlacement`                                                                                                         | offer "empty values last" when you [sort](./query-syntax#sort-nulls)                                                                  |
| `aggregateFns`, `bucketUnits`, `aggregateExpressions`, `conditionalAggregates`, `distinctFieldLists`, `nestedAggregates` | know which [totals](./aggregates) the database can compute                                                                            |
| `aggregateSearch: false`                                                                                                 | hide totals and charts while a text is searched: this source cannot do both in one request                                            |
| `readsByPost`                                                                                                            | send a long query [in the body of a `POST`](./query-syntax#long)                                                                      |
| `offline`                                                                                                                | know whether rows may lie on the device, [to work offline](./offline): `"seen"` or `"all"`                                            |

A key that is missing means "not supported", except `aggregateSearch`: it is there only when the two do not work together.

## Fields {#fields}

| Flag                                 | Meaning                                                                                |
| ------------------------------------ | -------------------------------------------------------------------------------------- |
| `sortable`, `filterable`             | exact: a sort or a filter on the field is accepted if and only if the flag is `true`   |
| `filterOps`                          | only these operators are accepted, for example `["$exists"]` on a JSON field           |
| `groupable`, `bucketable`, `numeric` | can be used in `$groupBy`, in a calendar bucket, in a calculation                      |
| `indexed`, `geo`                     | has an index; is a place for a geo search                                              |
| `readOnly`                           | cannot be written, see [below](#read-only-fields)                                      |
| `writeOnly`                          | can be written, never read: show an empty input, see [Write-Only Fields](./write-only) |
| `encrypted`                          | is stored encrypted: no filter and no sort                                             |
| `searchable`                         | is read by `$search`. Only on a table with [`@db.http.offline 'all'`](./offline#all)   |

A name that is not in `fields`, such as the parent of a nested object, cannot be used in a filter or a sort.

### Read-only fields {#read-only-fields}

`readOnly: true` stands on every field that a write cannot set. A second flag tells why:

| Flag           | The field is                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `derived`      | read out of a JSON value, see [Index a Field Inside JSON](/api/derived-columns)                                                            |
| `computed`     | calculated by the database in a view, see [Computed Columns](/views/computed-columns)                                                      |
| `hostComputed` | filled by your server after the read, see [Fields Your Server Fills](/views/host-computed). It can be selected, but not filtered or sorted |
| none of them   | a joined column of a [writable view](./writable-views), or a field that this user may not change                                           |

Show such a field, but give it no input. When a write contains it, the server drops the value without an error. On a read-only controller, only these fields have the flag: that nothing can be written is in `crud`.

## Requests that are served {#crud}

Each key of `crud` is a request that this controller has. A missing key means: not there, or not for this user.

| Key                            | Request                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `query`, `pages`, `one`, `geo` | the reads. The list names the parameters they take, without the `$`                     |
| `insert`                       | `POST`. `["onConflict"]` when existing rows can be [skipped](./crud#post-insert-ignore) |
| `update`, `replace`, `remove`  | `PATCH`, `PUT` and `DELETE`                                                             |

So this is the check for a table that is only read:

```ts
const isReadOnly = !["insert", "update", "replace", "remove"].some((op) => op in meta.crud);
```

A read-only controller lists the reads only. `geo` is there when the table has a geo index. A [time series](/adapters/mongodb-time-series) has `insert`, but no `one`, `update`, `replace` and `remove`. An [append-only table](/api/append-only) has `insert` and all reads.

::: warning `crud` protects nothing
It tells an interface what to show. A client can still send the request. To refuse it, see [Permissions](./permissions).
:::

If you write a permission layer, `DB_CRUD_HANDLERS` from `@atscript/moost-db` names the methods behind each key, for example `remove: ["remove", "removeComposite"]`. `VALUE_HELP_CRUD_HANDLERS` does the same for [value-help controllers](./dictionaries). `QUERY_CONTROLS`, `PAGES_CONTROLS` and `ONE_CONTROLS` are the complete lists of parameters.

## Change it per user

A role may see fewer fields, buttons or actions. That is done on the server with `applyMetaOverlay()`: see [Change What `/meta` Serves](./meta-hooks). Labels in the language of the user are in [Translations](./i18n).

## Caching {#caching}

`/meta` can differ per user, so the server lets a browser keep it, but not use it without asking:

```http
Cache-Control: private, no-cache
Vary: Authorization, Cookie
ETag: W/"6OLbisf-JucHBR5CJDhZFK"
```

When nothing changed for this user, the answer is a `304` without a body. The `ETag` is calculated from the bytes of the answer, after your overlay, so two roles never share one.

- **Never cache `/meta` by its URL alone**, for example in a service worker. One user would get the `/meta` of another.
- An overlay that builds a new object for every request is served without an `ETag`. How to avoid that is in [Change What `/meta` Serves](./meta-hooks), and there you also change the headers.
- With a translator, each language has its own `ETag`, and `Vary` also names `Accept-Language`.
- The [HTTP client](./client-meta) keeps `/meta` for you.

## Next steps

- [The `/meta` Contract](./meta-contract): every key and rule, exactly
- [HTTP Client](./client): typed requests from the browser
- [A Server for Tables and Forms](https://ui.atscript.dev/guide/server): Atscript UI builds both from `/meta`
