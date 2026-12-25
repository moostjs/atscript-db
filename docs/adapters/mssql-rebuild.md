---
description: "What a table rebuild with @db.sync.method 'recreate' keeps on SQL Server of what you added by hand: triggers, CHECK rules, indexes, foreign keys of other tables, change tracking; what is lost, what it refuses, such as a DENY or a login without VIEW DEFINITION, and what makes it fail."
---

# Rebuild a Table on SQL Server

[`@db.sync.method 'recreate'`](/sync/change-types#recreate) copies the rows into a new table, in one transaction. If anything fails, the old table stays as it was. What you added to the table by hand comes along, as it was:

- **triggers**, with their own text and settings, their first or last place, and disabled ones disabled. They do not fire on the copied rows,
- **`CHECK` rules**, trusted or not, and disabled ones,
- **indexes and unique constraints** of your own: the order of the keys, `INCLUDE`, the filter, `IGNORE_DUP_KEY`, and disabled ones,
- **foreign keys of other tables** that refer to it, untrusted and disabled ones as they were,
- **change tracking**, with its `TRACK_COLUMNS_UPDATED`. Its history starts at the rebuild. A reader of the changes that was up to date goes on as before. One that was behind cannot get the changes that it missed: `CHANGE_TRACKING_MIN_VALID_VERSION` tells it to read the table in full, as after a cleanup. The copied rows are no changes, so a value that the rebuild converted is not reported.

The foreign keys and defaults of the table itself follow the model, also where you changed them by hand: a foreign key that you disabled is enabled and checked again. These are not carried, as on PostgreSQL: rights given with `GRANT`, extended properties, sensitivity classifications, statistics of your own, `NOT FOR REPLICATION` of the foreign keys of other tables, and the other options of an index, such as the fill factor, compression, a filegroup or partitions. Give them again after the sync. A lost right only closes access. A `DENY` would open it, so that is [refused](#refused).

## Refused before any change {#refused}

The sync of the table stops before it changes anything, with a message that names the reason:

| The sync stops for                                                                                                                                 | Do this                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| a login of the sync without the right `VIEW DEFINITION` on the table, such as one with only `db_ddladmin`, `db_datareader` and `db_datawriter`     | `GRANT VIEW DEFINITION` on the table, its schema or the database, and sync again       |
| a security policy (row-level security)                                                                                                             | change the columns by hand, or take the table out of the policy, sync, and add it back |
| masked columns (dynamic data masking)                                                                                                              | remove the masks, sync, and add them back                                              |
| a `DENY` on the table or one of its columns                                                                                                        | revoke it, sync, and deny it again                                                     |
| a ledger table                                                                                                                                     | change its columns by hand                                                             |
| change data capture                                                                                                                                | disable it for the table, sync, and enable it again                                    |
| a trigger whose text cannot be read: encrypted, CLR, or one whose `CREATE TRIGGER … ON …` cannot be read, such as after a comment inside a comment | drop it, sync, and create it again                                                     |
| an index of your own that is no plain one, such as an XML, spatial, columnstore or vector index                                                    | drop it, sync, and create it again                                                     |
| a full-text index in another catalog than the one of Atscript DB                                                                                   | drop it, sync, and create it again                                                     |

## When an object does not fit {#does-not-fit}

The rebuild fails, and nothing changes, when one of your objects does not fit the new table. The message names it:

- it uses a column that the model drops,
- it is an index on a column whose new type cannot be a key, such as `NVARCHAR(MAX)`,
- it is a clustered index, and the new primary key is clustered too,
- it is a trusted `CHECK` rule that the converted values break.

Drop the object, sync, and create it again, as it fits the new table.

## Next steps

- [Change a Type](/sync/change-types): when sync builds a table again
- [Schema Changes on SQL Server](./mssql-schema)
- [Keys, Indexes and Foreign Keys](/sync/keys-and-indexes#own-rules): the same on other databases
