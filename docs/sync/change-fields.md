---
description: "Change the fields of a table that has rows: add a required field, make a field required, change a default, remove a field without breaking the app, move an object to JSON."
---

# Add, Change and Remove Fields

The examples change a table that has rows already:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string
}
```

## Add a field

An optional field is always safe. The rows have `null`:

```atscript
phone?: string
```

With a default, the rows get this value, also if the field is optional:

```atscript
@db.default 'basic'
plan: 'basic' | 'pro'
```

### Add a required field {#required}

```atscript
country: string
```

The old customers have no country, but the column does not accept `null`. So sync gives them an **empty value**, and does not tell you:

| Type                                            | Value in the rows that exist |
| ----------------------------------------------- | ---------------------------- |
| `string`, also `'a' \| 'b'`, an email or a UUID | `""`                         |
| `number`, `decimal`, a date                     | `0`                          |
| `boolean`                                       | `false`                      |
| a list                                          | `[]`                         |
| an object in one column, `@db.json`             | `{}`                         |

On SQLite, PostgreSQL and SQL Server this value stays the default of the column, so an app that does not know the field yet can go on inserting. MySQL keeps no default, and [such an app cannot insert](./ci-cd#two-versions).

**MongoDB fills in nothing** but a fixed `@db.default`: the field [stays missing](/adapters/mongodb-schema#documents) in the old documents.

These values may be ones that your own model refuses: `""` is no email, and `{}` lacks its required fields. You can read such a row, but not write the value back. A `db.geoPoint` has no empty value at all: PostgreSQL and MySQL refuse a required one while the table has rows. On SQL Server a [vector field](/adapters/mssql-search#vector-search) has none either, and sync tells you what to do.

If an empty value is wrong, take one of these ways:

- Give the field a **default**.
- Leave it **optional**.
- Fill the rows [in the same sync](./data-steps#fill-a-new-field), from your code.
- Fill them in **two deployments**. On MySQL this is the way for a database that is in use:
  1. Add `country?: string`, and write it from now on.
  2. Give the old rows a value: `updateMany({ country: null }, { country: "DE" })`.
  3. Change it to `country: string` in the next deployment.

A required **encrypted** field needs the last way, because sync cannot encrypt. Otherwise you get the error `"card" of customers is a required @db.encrypted field, and the rows of the table have no value for it`. So does a required **foreign key**: see [Foreign keys](./keys-and-indexes#new-foreign-key).

### Defaults that are calculated {#default-functions}

The rows that exist get what a new row would get: the time of the sync for `@db.default.now`, and a UUID of its own for each row with `@db.default.uuid`. If that is not what you want, make the field optional and fill the rows yourself.

## Optional to required {#optional-to-required}

`phone?: string` becomes `phone: string`. Empty rows get the `@db.default` of the field if it has one, otherwise the empty value from the table above. The plan says only `~ phone — non-nullable`. So fill the rows first, if `""` is wrong. MongoDB fills in nothing here either, also not a default.

The other direction changes no row.

## Change a default

A default is for new rows. The rows that exist keep their value, whatever you do to `@db.default`.

On PostgreSQL and MySQL a text with a default is a `VARCHAR(255)`, and without one a `TEXT`. On SQL Server it is an `NVARCHAR(255)`, and without one an `NVARCHAR(MAX)`. So the first default also changes the column. If a stored text is longer than 255 characters, the sync fails and nothing is lost: `value too long for type character varying(255)`. Set [`@expect.maxLength`](/api/field-types) to allow more.

## Remove a field {#remove}

::: danger The values are deleted
Sync deletes the column of a field that is no longer in the model. Only a backup brings it back.
:::

On a database that is in use, take three steps, each with its own deployment:

1. **Make it optional**, `product?: string`, and sync without `--safe`, which leaves this change out.
2. **Stop using it**: remove it from the model, and sync with [`--safe`](./safe-mode). The column stays, new rows leave it empty.
3. **Delete it**: sync without `--safe`, when you are sure that nobody needs the values.

Without the first step every insert fails after the second one: `null value in column "product" … violates not-null constraint`.

::: warning SQLite and SQL Server: your own index or view
If you created an index or a view that uses the column yourself, SQLite refuses to delete it: `error in index my_index after drop column`. Drop it first. On SQL Server an index, a `CHECK` rule or a schema-bound view of your own blocks it in the same way, and the message [names it](/adapters/mssql-schema#dependants).
:::

## Move an object to JSON and back {#json}

An object has [a column per field](/api/storage), or is one JSON value with `@db.json`.

**From JSON to columns** sync copies the values. If one does not fit its new column, such as a text in a number field, the old column stays with all values, and the sync of this table fails. An encrypted field, a `db.geoPoint` and a date that MySQL stores as a date cannot be filled this way, which is an error in the plan.

**From columns to JSON** sync does not copy. As long as the table has rows you get an error, and nothing changes:

```text
"address" of customers moves from one column per nested field to a single column. Sync does not copy the values, and dropping the old columns would lose them. Sync with --safe (it adds the new column and keeps the old ones), move the values, then sync again.
```

Do what it says while nobody writes to the table. In this example `address` was `{ city: string, zip: string }`, so a row without a `city` has no address:

::: code-group

```sql [PostgreSQL]
-- 1. npx asc db sync --safe
UPDATE customers
   SET address = jsonb_build_object('city', address__city, 'zip', address__zip)
 WHERE address__city IS NOT NULL;
-- 2. npx asc db sync
```

```sql [MySQL]
-- 1. npx asc db sync --safe
UPDATE customers
   SET address = JSON_OBJECT('city', address__city, 'zip', address__zip)
 WHERE address__city IS NOT NULL;
-- 2. npx asc db sync
```

```sql [SQLite]
-- 1. npx asc db sync --safe
UPDATE customers
   SET address = json_object('city', address__city, 'zip', address__zip)
 WHERE address__city IS NOT NULL;
-- 2. npx asc db sync
```

```sql [SQL Server]
-- 1. npx asc db sync --safe
UPDATE customers
   SET address = JSON_OBJECT('city': address__city, 'zip': address__zip)
 WHERE address__city IS NOT NULL;
-- 2. npx asc db sync
```

:::

::: danger Move the values before the next sync
After the first step, **every sync without `--safe` deletes the old columns**, also if you have not moved the values yet. An app that [syncs at start](./at-startup) does that too.
:::

On MongoDB the values have the same form with and without `@db.json`. But it counts as [another type](./change-types#recreate): add `@db.sync.method 'recreate'` for this sync.

## Change a field inside JSON

The table does not change, and neither do the rows. A field that you add is missing in old values, also if it is required, and one that you remove is still in them. To correct them, [rewrite the rows](./rewrite-rows).

**On MongoDB a field that you remove is deleted**, also inside a list or a `@db.json` object. `--safe` keeps it.

## Next steps

- [Change a Type](./change-types)
- [Rename](./rename)
- [Change Data Once](./data-steps)
