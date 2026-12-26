---
description: "Every change of a model in tables: what sync does to the database, what happens to the rows you have, and what --safe leaves out."
---

# What Sync Changes

What happens to the rows I have? Look up your change here. The tables describe SQLite, PostgreSQL, MySQL and SQL Server. What is special on SQL Server is on [Schema Changes on SQL Server](/adapters/mssql-schema). [MongoDB](/adapters/mongodb-schema#documents) has no columns, so less happens there. The [memory database](/adapters/memory) starts empty.

"Left out" means that a sync with [`--safe`](./safe-mode) does not make this change.

## Fields {#columns}

| Change in the model                                                                      | Rows that exist                                                                                            | With `--safe`                            |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| new optional field                                                                       | `null`                                                                                                     | done                                     |
| new field with `@db.default 'free'`                                                      | get `'free'`                                                                                               | done                                     |
| **new required field without a default**                                                 | **get an empty value**: `""`, `0`, `false`, `[]` or `{}`. [Sync does not say so](./change-fields#required) | done                                     |
| new field with `@db.default.now` or `.uuid`                                              | get the time of the sync, or each row a UUID of its own                                                    | done                                     |
| new required [encrypted](/api/encryption) field                                          | error, nothing changes                                                                                     | error                                    |
| new required [foreign key](./keys-and-indexes#new-foreign-key)                           | the sync of this table fails                                                                               | fails                                    |
| [optional to required](./change-fields#optional-to-required)                             | `null` becomes the default of the model, or the same empty value                                           | left out                                 |
| required to optional                                                                     | stay                                                                                                       | left out                                 |
| other default, or none                                                                   | stay. It counts for new rows                                                                               | left out                                 |
| other [collation](/api/collation)                                                        | stay. If two texts of a unique field are equal now, the sync fails and changes nothing                     | left out. `'nocase'` on PostgreSQL: done |
| [renamed](./rename) with `@db.column.renamed`                                            | stay                                                                                                       | done                                     |
| **renamed without it**                                                                   | **the values are lost**: it is a removed and a new field                                                   | adds the new column, keeps the old one   |
| [removed](./change-fields#remove)                                                        | **the values are lost**                                                                                    | left out                                 |
| <a id="recreate-copy-and-swap"></a>[another type](./change-types)                        | converted. If one value does not fit, the column stays as it was. SQLite needs an annotation               | **done**                                 |
| <a id="json-column-copy"></a>object with [`@db.json`](./change-fields#json) gets columns | values are copied                                                                                          | copied, the old column stays             |
| object in columns gets `@db.json`                                                        | error, nothing changes. [How to move them](./change-fields#json)                                           | adds an empty column, keeps the old ones |
| other fields inside a `@db.json` object or a list                                        | stay as they are stored                                                                                    | nothing to do                            |
| stricter rule, such as `@expect.min`                                                     | stay. They are checked at [the next write](./rewrite-rows)                                                 | nothing to do                            |
| <a id="derived-columns"></a>new or changed [derived column](/api/derived-columns)        | calculated for all rows                                                                                    | added, a change is left out              |

## Tables {#tables}

| Change in the model                                                                                                            | Rows that exist                                   | With `--safe`                                |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- | -------------------------------------------- |
| new table                                                                                                                      |                                                   | done                                         |
| new table, but [a table of your own](./keys-and-indexes#by-hand) has the name                                                  | stay. **What the model does not have is deleted** | keeps it                                     |
| renamed with [`@db.table.renamed`](./rename#table)                                                                             | stay                                              | done                                         |
| **removed, excluded, or renamed without the annotation**                                                                       | **the table is deleted**                          | left out, [until later](./safe-mode#pending) |
| type of a column, with [`@db.sync.method 'drop'`](./change-types#drop)                                                         | **all rows of the table are deleted**             | left out                                     |
| engine, character set, collation on MySQL                                                                                      | stay                                              | done                                         |
| options of a [capped collection](/adapters/mongodb-schema#capped) or a [time series](/adapters/mongodb-time-series#collection) | see there                                         | mostly left out                              |

## Keys and indexes {#indexes}

| Change in the model                                                   | Rows that exist                                                              | With `--safe`                             |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------- |
| [other primary key](./keys-and-indexes#primary-key)                   | stay, if the new key is unique and never empty. Otherwise the run is refused | left out                                  |
| new, changed or removed index                                         | stay                                                                         | done                                      |
| new [unique index](./keys-and-indexes#unique) over equal values       | stay, but the index is not created and the sync fails                        | fails                                     |
| [foreign key](./keys-and-indexes#foreign-keys) on a field that exists | must fit. Otherwise the sync fails, on SQLite it is not checked              | done                                      |
| other `onDelete` or `onUpdate`                                        | stay                                                                         | done, [not always on SQLite](./safe-mode) |

## Views {#views}

A view has no rows of its own. If it changes, sync creates it again, and with it <a id="views-that-read-views"></a>the views that read it: see [Views in Sync](./views). On PostgreSQL its rights are lost, and a materialized view is filled again.

## Not synced {#not-synced}

- **Values.** Sync changes tables. To fill or correct rows, add a [data step](./data-steps).
- **Users, rights, triggers, procedures, sequences, partitions.** They are not in the model.
- **What you created yourself.** Your own tables and views stay, unless a model has the same name. An index, a trigger or a column of your own on a synced table [can get lost](./keys-and-indexes#own-rules).
- **Settings of the server**, such as time zone and character set of the database.
- **An annotation for the collation that you remove.** The column keeps what it has. To change it, write `@db.column.collate` with another value.

## Next steps

- [Add, Change and Remove Fields](./change-fields)
- [Change a Type](./change-types)
- [Safe Mode](./safe-mode)
