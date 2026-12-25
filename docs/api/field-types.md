---
description: "Which column each Atscript type becomes on SQLite, PostgreSQL, MySQL and MongoDB, and how to choose another one."
---

# Field Types

The type of a field decides what a write accepts and which column it gets. You rarely need this page: rows look the same in your code on every database.

| Type in the model           | SQLite               | PostgreSQL            | MySQL                | MongoDB         |
| --------------------------- | -------------------- | --------------------- | -------------------- | --------------- |
| `string`                    | `TEXT`               | `TEXT`                | `TEXT`               | string          |
| `number`                    | `REAL`               | `DOUBLE PRECISION`    | `DOUBLE`             | number          |
| `number.int`                | `REAL`               | `INTEGER`             | `INT`                | number          |
| `long`                      | `INTEGER`            | `BIGINT`              | `BIGINT`             | Int64           |
| `decimal`                   | `REAL`               | `NUMERIC(10,2)`       | `DECIMAL(10,2)`      | Decimal128      |
| `boolean`                   | `INTEGER`            | `BOOLEAN`             | `TINYINT(1)`         | boolean         |
| a list, a tuple, `@db.json` | `TEXT` (JSON)        | `JSONB`               | `JSON`               | array or object |
| a nested object             | one column per field | one column per field  | one column per field | object          |
| `db.geoPoint`               | `TEXT` (JSON)        | `geography` (PostGIS) | `POINT`              | GeoJSON point   |
| `@db.encrypted`             | `TEXT`               | `TEXT`                | `TEXT`               | string          |

In memory, the values are kept as they are.

[Subtypes](https://atscript.dev/packages/typescript/primitives-reference#text) such as `string.email` add a check and use the column of their base type. [Vectors](/search/vector-search) have a column type of their own only with the vector extension of the database.

## Text

- With [`@expect.maxLength 80`](https://atscript.dev/packages/typescript/annotations-reference) the column is `VARCHAR(80)` on PostgreSQL and MySQL.
- **A primary key and a field with a default are `VARCHAR(255)`** on PostgreSQL and MySQL if you give no maximum length. Set `@expect.maxLength` when such a value can be longer.
- An `@db.default.uuid` field is `CHAR(36)` on MySQL.

## Numbers

| Type                                  | SQLite    | PostgreSQL         | MySQL                         |
| ------------------------------------- | --------- | ------------------ | ----------------------------- |
| `number.int.int8`, `.uint8`           | `REAL`    | `SMALLINT`         | `TINYINT`, `TINYINT UNSIGNED` |
| `number.int.int16`                    | `REAL`    | `SMALLINT`         | `SMALLINT`                    |
| `number.int.uint16`                   | `REAL`    | `INTEGER`          | `SMALLINT UNSIGNED`           |
| `number.int.int32`                    | `REAL`    | `INTEGER`          | `INT`                         |
| `number.int.uint32`                   | `REAL`    | `BIGINT`           | `INT UNSIGNED`                |
| `number.int.int64`, `.uint64`         | `REAL`    | `BIGINT`           | `BIGINT`, `BIGINT UNSIGNED`   |
| `number` with `@db.default.increment` | `INTEGER` | `BIGINT`           | `BIGINT`                      |
| `number.timestamp`                    | `REAL`    | `DOUBLE PRECISION` | `DOUBLE`                      |
| a timestamp with `@db.default.now`    | `REAL`    | `BIGINT`           | `TIMESTAMP`                   |

- A `number` as the primary key is an `INTEGER` on SQLite.
- `@db.column.precision 10, 2` sets the digits of a `decimal`: ten in total, two of them after the point. It works on a `number` too. See [Exact Numbers](/api/exact-numbers).
- A MySQL `TIMESTAMP` keeps [whole seconds](/adapters/mysql-time) unless you say otherwise.

A foreign key has the column type of the key it points to.

## Choose the column type yourself

`@db.mysql.type` and `@db.pg.type` set the type of one column. The value goes into the database as you write it:

```atscript
@db.mysql.type 'MEDIUMTEXT'
description: string
```

These annotations need the [plugin of the database](/guide/setup#annotations-of-one-database). If you change the type of a column that exists, see [Change a Type](/sync/change-types).

## Next steps

- [Exact Numbers](/api/exact-numbers): which number type for prices and ids
- [Nested Objects and JSON](/api/storage)
- [PostgreSQL](/adapters/postgresql) and [MySQL](/adapters/mysql): what is special there
