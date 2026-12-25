---
description: "Views and derived fields on SQL Server: how long a derived text can be, how values inside JSON are read on SQL Server 2022 and 2025, the compatibility level 170, and the views that fail at sync."
---

# Views and Derived Fields on SQL Server

[Views](/views/) and [derived fields](/api/derived-columns) work on SQL Server as on the other SQL databases. A derived field is calculated when you write the row, and stored. This page is about what is special: the length of a derived text, how a value inside JSON is read, and what makes a view fail at [schema sync](/sync/).

## Derived text fields {#derived-text}

A derived text field holds up to 4,000 characters, unless `@expect.maxLength` sets a length. Nothing longer can come out of JSON, so nothing is cut.

With an index, a value of more than 850 characters (1,700 bytes, the most that SQL Server indexes) is refused when its row is written, with `INVALID_QUERY`, a `400` in the REST API.

## Values inside JSON {#json-values}

This is about derived fields, and about view columns that read a value inside a JSON field or a `@db.json` field.

| The value in the JSON                                        | SQL Server 2025 and Azure SQL, compatibility level 170 or higher | SQL Server 2022, or a level below 170                           |
| ------------------------------------------------------------ | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| another JSON type than in the model: `"5"` in a number field | empty                                                            | converted: `"5"` reads as `5`, `5` as `"5"`, `"true"` as `true` |
| a list or an object                                          | empty                                                            | empty                                                           |
| a string of more than 4,000 characters                       | empty                                                            | empty                                                           |

<!-- AZURE: the typed read on Azure SQL (JSON_QUERY … WITH ARRAY WRAPPER at level 170) is checked in the pass. -->

Rows that Atscript DB writes always hold the types of the model, so this shows only for JSON that other programs write.

- **Keep the level at 170 or higher.** Views and derived fields made at level 170 fail to read (error 319) if you lower the level below 170, or move the database to SQL Server 2022.
- **After you raise a database to level 170**, views read by type from the next sync that applies changes, or from a forced one (`npx asc db sync --force`).
- **Derived fields made before keep the old way** until they are built again. So for JSON of other programs, a view column and a derived field over the same value can differ: `"5"` reads as `5` in the derived field, and as empty in the view. To build a derived field again, remove it and sync, then add it back and sync. Its values come from the JSON field, so nothing is lost.

## Views that fail at sync {#views}

- **`min` and `max` of a boolean inside JSON** fail when the view is synced, with an error that names the view: SQL Server has no `min` and `max` of a `BIT`. Over a boolean column they work.
- **A join that compares two text columns with different collations** fails when the view is synced (SQL Server error 468). Joins along relations never meet this, because a foreign key has the [collation of its target](./mssql-schema#collation).
- **A view with `@db.schema 's'` over a table without a schema:** SQL Server looks for the table in the schema of the view first. So the view reads `s.orders` if such a table exists. With a login whose default schema is not `dbo`, creating the view fails instead. Give the table its schema too when names repeat across schemas.

[Materialized views](/views/view-types) are normal views on SQL Server. They are always up to date, and there is nothing to refresh.

## Next steps

- [Index a Field Inside JSON](/api/derived-columns)
- [Views in Sync](/sync/views)
- [Schema Changes on SQL Server](./mssql-schema)
