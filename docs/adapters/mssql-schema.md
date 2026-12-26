---
description: "What schema sync does on SQL Server: what stays after a failed run, type changes, text lengths and long keys, unique fields that may be empty, collations, objects in the way, counted keys and schemas."
---

# Schema Changes on SQL Server

[Schema sync](/sync/) changes most things on SQL Server in place, with `ALTER TABLE`. This page is about what is special there. What each change does to your rows is in [What Sync Changes](/sync/what-gets-synced).

## After a failed run {#failed-run}

SQL Server can undo changes of a table, and sync uses this: the column changes of a table run in one transaction. If one of them fails, the table is as it was, with all its values. The other tables of the run keep their changes. [`@db.sync.method 'recreate'`](/sync/change-types#recreate) is one transaction too, and keeps what you added to the table by hand: see [Rebuild a Table](./mssql-rebuild).

A new required field keeps its empty value as its default in the database. So an app that does not know the field yet can go on inserting, as in [Deploy](/sync/ci-cd#two-versions).

## Change a type {#column-type-changes}

| Change                                                                | Result                                                                                               |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| fewer digits after the point, `@db.column.precision 10, 3` to `10, 1` | **rounded without a message**, as on PostgreSQL                                                      |
| `number` to `decimal`                                                 | rounded                                                                                              |
| a fraction to a whole number, `1.5` into `number.int`                 | refused. The table stays as it was                                                                   |
| a number other than `0` and `1` to `boolean`                          | refused                                                                                              |
| a `string` with `@expect.maxLength` to a list or an object            | **not checked**: a row with other text than JSON cannot be read afterwards. Change such values first |

A column that loses `@db.default.increment`, or turns from a `number` into text, is built again. It moves to the end of the table. If such a column has a mask of dynamic data masking, remove the mask before the change.

## Text length and long keys {#text-length}

- **A text field gets an index.** Without `@expect.maxLength`, its column is `NVARCHAR(MAX)`, and SQL Server cannot index that. With the first index it becomes `NVARCHAR(255)`. A stored value of more than 255 characters makes the index fail, with a message that names the column. Nothing is cut. When the last index goes, the column is `NVARCHAR(MAX)` again.
- **Keys of several text fields.** SQL Server indexes at most 900 bytes of a primary key, and 1,700 bytes of another index. A text column of 255 characters takes 510 bytes, so a key of two or more text fields can be too long for a value. Such a value is refused when it is written, with a `400`: `Value too long for a key`. Usual keys are far shorter. `@expect.maxLength` makes the column smaller.
- **Derived text fields** have their own rules: see [Views and Derived Fields](./mssql-views#derived-text).

## Unique fields that may be empty {#unique-optional}

On its own, SQL Server lets only one row leave a unique field empty. Atscript DB makes it work as on every database: many rows may leave it empty. Two cases are different, because SQL Server cannot filter their index:

- a unique [derived field](/api/derived-columns),
- a unique field that a foreign key refers to. For a unique index over several fields, this holds when a foreign key refers to exactly these fields. Other unique indexes of the same fields still allow many empty values.

Then only one row may leave the field empty. A second one is refused as a duplicate, with `CONFLICT`.

- **A foreign key starts to refer to a field that several rows leave empty already.** The sync of that table fails with a message that names the index, and the table stays as it was. The foreign key of the other table is not added either. Fill or delete those rows, then sync again.
- **No foreign key of your models refers to the field any more.** Sync drops the foreign keys of your tables that still use its index, and many empty values are allowed again.
- **Sync never drops a foreign key of a table outside your models**: a table made by hand, a table that [safe mode](/sync/safe-mode) keeps, or a table removed from the models in the same run. When such a foreign key uses an index that sync must filter or drop, or a field that turns from required to optional, the sync of that table fails with a message that names the foreign key, and the table stays as it was. Drop that foreign key, or add its table to your models, then sync again. A table that the run removes is dropped at the end of that run, so the next run succeeds.

## Collations {#collation}

- If you add or change [`@db.column.collate`](/api/collation) at a field, sync changes the column, and the foreign keys that refer to it follow.
- **A foreign key has the collation of the field that it refers to**, as SQL Server requires. A collation of its own is not used, and sync writes a warning.
- A referring column that also has an index, a computed column that uses it, or another foreign key does not follow at once. Its foreign key is left out, with a warning. The sync of its own table changes the column and adds the foreign key again.
- **`@db.mssql.collate` without `@db.column.collate` is not compared.** A change of it is applied when the column changes for another reason. The same is true on PostgreSQL and MySQL.

## Objects in the way {#dependants}

Sync moves its own indexes, defaults, keys, foreign keys and derived columns out of the way of a change, and puts them back. It does not move what you made yourself. If an index of your own, a `CHECK` rule or a schema-bound view uses the column, SQL Server refuses the change. The entry of the table in the result of the sync shows the message of the server, which names the object. Drop it, sync, and create it again. A spatial index of your own blocks a change of the primary key in the same way (SQL Server error 3734).

- **Foreign keys of other tables** on a column whose type changes are put back when their own column has the new type already. A table of the same models follows in the same run. Otherwise the foreign key stays dropped, and sync writes a warning that names it, with the statement that adds it back.
- **Renaming a table or a field** renames the constraints that Atscript DB named after it (`PK_…`, `DF_…`, `FK_…`). Constraints with other names keep theirs.

## Counted keys {#increment}

- **Only the primary key can have `@db.default.increment`**, as a table has one counter (`IDENTITY`). Elsewhere sync refuses the table: `"orders.number": SQL Server supports only the primary key's @db.default.increment (one IDENTITY per table)`.
- **Moving the counter to another column in one run fails.** Remove the old one in one run, and add the new one in the next.

## Your own column type {#type-override}

`@db.mssql.type` needs the size of the type: `NVARCHAR(100)`, `DECIMAL(18,4)`, `DATETIME2(7)`. A type without it reads back with one, so sync would see a change at every run. Other names of the same type are fine: `INTEGER`, `DEC(18,4)`, `FLOAT(53)`, `DOUBLE PRECISION`.

## Schemas {#schema-support}

`@db.schema 'analytics'` puts a table or a view into a schema of SQL Server. Sync creates the schema if it is missing; your login needs the right to do so. Without the annotation, the table goes into the default schema of your login, usually `dbo`.

## Next steps

- [Refused and Failed Runs](/sync/errors)
- [Change a Type](/sync/change-types)
- [Rebuild a Table on SQL Server](./mssql-rebuild)
- [Views and Derived Fields on SQL Server](./mssql-views)
- [SQL Server](./mssql): column types and annotations
