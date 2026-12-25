---
description: "Choose the column types of your database, convert values in both directions, prepare keys, let the database fill defaults, and add annotations of your own."
---

# Keys, Types and Values

This page is about the way from the model to your database: which type a column gets, how a value is stored and read, and which values the database fills in. The examples extend the [SQL adapter](./sql-adapter).

## The type of a column {#typemapper}

`typeMapper(field)` returns the type of the column as your database writes it:

```ts
  override typeMapper(field: TDbFieldMeta): string {
    if (field.encrypted || field.storage === "json") return "TEXT";
    if (field.fkTargetField) return this.typeMapper(field.fkTargetField);
    if (isTime(field) || field.designType === "decimal") return "TEXT";
    if (field.designType === "boolean" || field.designType === "long") return "INTEGER";
    if (field.designType === "number") return field.isPrimaryKey ? "INTEGER" : "REAL";
    return "TEXT";
  }
```

| `field.`        | Meaning                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| `designType`    | `"string"`, `"number"`, `"boolean"`, `"decimal"`, `"long"`, `"array"`, `"object"`, `"json"`, `"union"` |
| `storage`       | `"column"`, `"flattened"` (a field of a nested object) or `"json"`                                     |
| `optional`      | the column must accept `NULL`: the field, or an object around it, is optional or `\| null`             |
| `isPrimaryKey`  | part of the primary key                                                                                |
| `encrypted`     | the value is [encrypted](/api/encryption) text. Give it a type without a limit                         |
| `isGeoPoint`    | a [place on the map](/search/geo-search)                                                               |
| `fkTargetField` | the field that a foreign key refers to. Use the same type                                              |
| `collate`       | the [rule for comparing text](/api/collation)                                                          |
| `defaultValue`  | `{ kind: "value", value: "0" }`, always as text, or `{ kind: "fn", fn: "increment", start: 100 }`      |
| `type.metadata` | all annotations, for example `type.metadata.get("expect.maxLength")`                                   |

- **Return the same text for the same field, always.** Schema sync compares it with the last run. If the type depends on the server, for example on an installed extension, ask the server in `prepareTypeMapper()`, which runs before.
- **`space.getReferencedFields(table, schema)`** returns the fields of a table that foreign keys of other tables refer to. You need it if such a column must have a shorter type. [`registerSpace`](#other-methods) gives you the space.

## Convert values {#format-value}

`formatValue(field)` returns how one field is stored and read. The library calls it once per field, and then uses your two functions in rows, updates and filters. Here, times are stored as readable text:

```ts
// src/value-adapter.ts
import type { TDbDefaultFn, TDbFieldMeta, TValueFormatterPair } from "@atscript/db";
import { SqlAdapter } from "./sql-adapter.ts";

function isTime(field: TDbFieldMeta): boolean {
  const { type } = field.viewSourceField ?? field;
  return type.type.kind === "" && type.type.tags.has("timestamp");
}

export class ValueAdapter extends SqlAdapter {
  override formatValue(field: TDbFieldMeta): TValueFormatterPair | undefined {
    if (!isTime(field)) return undefined;
    return {
      toStorage: (value) => (typeof value === "number" ? new Date(value).toISOString() : value),
      fromStorage: (value) => (typeof value === "string" ? Date.parse(value) : value),
    };
  }
```

```ts
await orders.insertOne({ id: 1, total: "19.90", createdAt: 1798164112724 });

// in the table
{ id: 1, total: "19.90", createdAt: "2026-12-25T02:01:52.724Z" }
```

- **A filter with `createdAt: { $gt: … }` is converted too.** So choose a form that your database sorts in the right order.
- **Return a single function** if only writing needs a conversion.
- **`undefined` means no conversion.** The library itself reads `0` and `1` as booleans, and parses JSON text.
- **In a view, look at `field.viewSourceField ?? field`.** The first one is the field of the table that the column shows. The view's own field does not have its annotations.

### Exact numbers {#exact}

[`decimal` and `long`](/api/exact-numbers) are text for the user, so that no digit is lost. Your functions work next to a step of the library:

| Direction         | What happens                                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| to the database   | a `long` in a filter is first cleaned (`" +05"` becomes `"5"`). Then `toStorage` gets it and returns what your driver needs, for example a `bigint` |
| from the database | first your `fromStorage`. If it returns a number, a `bigint` or an object of the driver, the library makes it text                                  |

- **Read large integers without loss.** Many drivers return a JavaScript number, which is wrong above 2^53. `this._table.getMetadata().longFields` has the columns for which you must turn on the exact mode of the driver.
- **In that mode, a `number` column may arrive as `bigint` or text.** Convert it with `numericToNumber(value)`.
- **If your database stores exact numbers as text**, `"10"` is less than `"9"`. Compare them with `compareExact(a, b)`.
- `longParam(value)` from `@atscript/db-sql-tools` makes a `bigint` from the text.

The values of a [`$having`](/api/aggregation) do not belong to a column, so `formatValue` does not see them. If your database cannot compare its sum with a text, add this method:

```ts
  override exactComparand(kind: "decimal" | "long", text: string): unknown {
    return kind === "long" ? BigInt(text) : Number(text);
  }
```

## Nested objects {#nested-objects}

By default, a nested object is spread over several columns: `address.city` is `address__city`. A database that stores objects returns `true` from `supportsNestedObjects()`. Then your adapter gets objects and lists as they are, and paths with a dot in filters:

```ts
{ name: "Ada", address: { city: "Rome" }, tags: ["vip"] } // data
{ "address.city": "Rome" } // filter
```

A filter `{ address: null }` still arrives as one `$exists` condition for each field of the object.

## Values that the database fills in {#nativedefaultfns}

The library fills in [defaults](/api/defaults) before it calls you. If your database shall do it, list the functions:

```ts
  override nativeDefaultFns(): ReadonlySet<TDbDefaultFn> {
    return new Set<TDbDefaultFn>(["now", "uuid"]);
  }
```

| Function      | If it is in the list                                                                           | If not                                      |
| ------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `"now"`       | the field is missing in `data`. Write a `DEFAULT` in your `ensureTable`                        | the library fills in the time               |
| `"uuid"`      | the same, with a random id                                                                     | the library fills in an id                  |
| `"increment"` | no difference: the number always comes from the database                                       |                                             |
| `"store"`     | your store fills in the value, and you know [`@db.default.store`](/api/defaults#default-store) | a table with such a field refuses every use |

If the database fills in the primary key, return it in `insertedId`. Values of `@db.default 'text'` always come from the library, but a `DEFAULT` for them helps other programs that write to the table. `parseDefaultLiteral(field.designType, defaultValue.value)` returns the value itself.

## Keys {#prepare-id}

`prepareId(id, fieldType)` converts the value of a key, in an insert as well as in `findById`. You need it if the database has a type of its own for ids:

```ts
  override prepareId(id: unknown, fieldType: TAtscriptAnnotatedType): unknown {
    if (resolveDesignType(fieldType) !== "number") return id;
    const number = Number(id);
    if (!Number.isSafeInteger(number)) throw new Error(`${String(id)} is no valid id`);
    return number;
  }
```

- **A number can arrive as text**, for example `"7"` from a URL. The type is already checked.
- **Throw if the value cannot be a key.** `findById` then finds nothing, without a query. An insert fails with your error.

## Your own annotations {#own-annotations}

An option of your database can be an annotation, such as `@db.shopdb.comment`. It needs a plugin, which users add to their `atscript.config`:

```ts
// src/plugin.ts
import { AnnotationSpec, type TAtscriptPlugin } from "@atscript/core";

const comment = new AnnotationSpec({
  description: "A comment that the database stores with the table.",
  nodeType: ["interface"],
  argument: { name: "text", type: "string", description: "The comment" },
});

export const ShopDbPlugin = (): TAtscriptPlugin => ({
  name: "shopdb",
  config: () => ({ annotations: { db: { shopdb: { comment } } } }),
});
```

Your adapter reads it before the table is ready:

```ts
  override onBeforeFlatten(type: TAtscriptAnnotatedType): void {
    this.comment = type.metadata.get("db.shopdb.comment" as never) as string | undefined;
  }
```

| Method                                 | When                                                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `onBeforeFlatten(type)`                | first. For annotations of the table                                                            |
| `onFieldScanned(path, type, metadata)` | once per field. For annotations of fields. Fields of [related tables](/relations/) do not come |
| `onAfterFlatten()`                     | last. Now `this._table` knows all fields                                                       |

If the option belongs into `CREATE TABLE`, tell schema sync about it: see [table options](./sync#table-options).

## What the table knows {#table-metadata}

`this._table` describes the table:

| `this._table.`                          | Content                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `tableName`, `schema`                   | the names. `this.resolveTableName()` joins them                                                  |
| `storedDescriptors`                     | the `field` objects of all columns that rows are written to. Use this one for `CREATE TABLE`     |
| `columnDescriptors`                     | the same, plus [derived columns](/api/derived-columns)                                           |
| `primaryKeys`                           | the key fields, with the names of the **model**                                                  |
| `physicalPath(field)`                   | the column of a field                                                                            |
| `metaIdPhysical`                        | the column of a key with one field                                                               |
| `uniqueKeySets`                         | all unique combinations, as lists of columns                                                     |
| `indexes`, `foreignKeys`                | see [Indexes and Foreign Keys](./sync-indexes)                                                   |
| `versionColumnPhysical`, `versionToken` | see [Row Versions](./versions)                                                                   |
| `isView`                                | `true` for a [view](./views). Do not use `instanceof`: an app can load two copies of the library |
| `type`                                  | the model, with the annotations of the table in `type.metadata`                                  |

`fieldDescriptors` also lists ignored fields and fields of relations, so check `field.ignored` there.

## Other methods {#other-methods}

| Method                       | Use it to                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getAdapterTableName(type)`  | take the table name from an annotation of your own                                                                                                                                         |
| `getMetadataOverrides(meta)` | add a key that the model does not have: `{ injectFields: [{ path, type }], removePrimaryKeys, addPrimaryKeys, addUniqueFields, addUniqueKeys }`                                            |
| `getValidatorPlugins()`      | check or change values together with the [validation](/api/validation). A list of functions `(ctx, type, value) => boolean \| undefined`, where `undefined` leaves the check to the others |
| `registerSpace(space)`       | keep the `DbSpace`, for example to share data between the adapters of its tables                                                                                                           |
| `dispose()`                  | stop timers when the space is [closed](/guide/connect#closing). Do not close the driver here, because all tables share it                                                                  |
| `this._log(sql, params)`     | print a statement if the user has called `setVerbose(true)`. `this.logger` is for warnings                                                                                                 |

::: warning One adapter has no table
The space creates one more adapter for its own work, such as dropping tables that are gone. There, `this._table` is `undefined`. Methods that get a table name as an argument must not use it.
:::

## Next steps

- [Writes](./writes)
- [Schema Sync](./sync)
- [Field Types](/api/field-types) and [Nested Objects and JSON](/api/storage), as the user sees them
