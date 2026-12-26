---
description: "Which column each Atscript type becomes on SQLite, PostgreSQL, MySQL, SQL Server and MongoDB, and how to choose another one."
---

# Field Types

The type of a field decides what a write accepts and which column it gets. You rarely need this page: rows look the same in your code on every database.

| Type in the model           | SQLite               | PostgreSQL            | MySQL                | SQL Server             | MongoDB         |
| --------------------------- | -------------------- | --------------------- | -------------------- | ---------------------- | --------------- |
| `string`                    | `TEXT`               | `TEXT`                | `TEXT`               | `NVARCHAR(MAX)`        | string          |
| `number`                    | `REAL`               | `DOUBLE PRECISION`    | `DOUBLE`             | `FLOAT`                | number          |
| `number.int`                | `REAL`               | `INTEGER`             | `INT`                | `INT`                  | number          |
| `long`                      | `INTEGER`            | `BIGINT`              | `BIGINT`             | `BIGINT`               | Int64           |
| `decimal`                   | `REAL`               | `NUMERIC(10,2)`       | `DECIMAL(10,2)`      | `DECIMAL(10,2)`        | Decimal128      |
| `boolean`                   | `INTEGER`            | `BOOLEAN`             | `TINYINT(1)`         | `BIT`                  | boolean         |
| a list, a tuple, `@db.json` | `TEXT` (JSON)        | `JSONB`               | `JSON`               | `NVARCHAR(MAX)` (JSON) | array or object |
| a nested object             | one column per field | one column per field  | one column per field | one column per field   | object          |
| `db.geoPoint`               | `TEXT` (JSON)        | `geography` (PostGIS) | `POINT`              | `GEOGRAPHY`            | GeoJSON point   |
| `@db.encrypted`             | `TEXT`               | `TEXT`                | `TEXT`               | `NVARCHAR(MAX)`        | string          |

In memory, the values are kept as they are.

[Subtypes](https://atscript.dev/packages/typescript/primitives-reference#text) such as `string.email` add a check and use the column of their base type. [Vectors](/search/vector-search) have a column type of their own only with the vector extension of the database, and on SQL Server 2025 and Azure SQL.

## Text

- With [`@expect.maxLength 80`](https://atscript.dev/packages/typescript/annotations-reference) the column is `VARCHAR(80)` on PostgreSQL and MySQL, and `NVARCHAR(80)` on SQL Server.
- **A primary key and a field with a default are `VARCHAR(255)`** on PostgreSQL and MySQL if you give no maximum length. Set `@expect.maxLength` when such a value can be longer.
- On SQL Server they are `NVARCHAR(255)`, and so is a text field in an index or one that a foreign key refers to: see [Text length and long keys](/adapters/mssql-schema#text-length).
- An `@db.default.uuid` field is `CHAR(36)` on MySQL, and `NCHAR(36)` on SQL Server.

## Numbers

| Type                                  | SQLite    | PostgreSQL         | MySQL                         | SQL Server            |
| ------------------------------------- | --------- | ------------------ | ----------------------------- | --------------------- |
| `number.int.int8`, `.uint8`           | `REAL`    | `SMALLINT`         | `TINYINT`, `TINYINT UNSIGNED` | `SMALLINT`, `TINYINT` |
| `number.int.int16`                    | `REAL`    | `SMALLINT`         | `SMALLINT`                    | `SMALLINT`            |
| `number.int.uint16`                   | `REAL`    | `INTEGER`          | `SMALLINT UNSIGNED`           | `INT`                 |
| `number.int.int32`                    | `REAL`    | `INTEGER`          | `INT`                         | `INT`                 |
| `number.int.uint32`                   | `REAL`    | `BIGINT`           | `INT UNSIGNED`                | `BIGINT`              |
| `number.int.int64`, `.uint64`         | `REAL`    | `BIGINT`           | `BIGINT`, `BIGINT UNSIGNED`   | `BIGINT`              |
| `number` with `@db.default.increment` | `INTEGER` | `BIGINT`           | `BIGINT`                      | `BIGINT IDENTITY`     |
| `number.timestamp`                    | `REAL`    | `DOUBLE PRECISION` | `DOUBLE`                      | `BIGINT`              |
| a timestamp with `@db.default.now`    | `REAL`    | `BIGINT`           | `TIMESTAMP`                   | `BIGINT`              |

- A `number` as the primary key is an `INTEGER` on SQLite.
- `@db.column.precision 10, 2` sets the digits of a `decimal`: ten in total, two of them after the point. It works on a `number` too. See [Exact Numbers](/api/exact-numbers).
- A MySQL `TIMESTAMP` keeps [whole seconds](/adapters/mysql-time) unless you say otherwise.

A foreign key has the column type of the key it points to.

## Choose the column type yourself

`@db.mysql.type`, `@db.pg.type` and `@db.mssql.type` set the type of one column. The value goes into the database as you write it:

```atscript
@db.mysql.type 'MEDIUMTEXT'
description: string
```

These annotations need the [plugin of the database](/guide/setup#annotations-of-one-database). On SQL Server, write the type [with its size](/adapters/mssql-schema#type-override), such as `NVARCHAR(100)`. If you change the type of a column that exists, see [Change a Type](/sync/change-types).

## Next steps

- [Exact Numbers](/api/exact-numbers): which number type for prices and ids
- [Nested Objects and JSON](/api/storage)
- [PostgreSQL](/adapters/postgresql), [MySQL](/adapters/mysql) and [SQL Server](/adapters/mssql): what is special there
