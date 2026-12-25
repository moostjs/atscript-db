---
description: "What a table rebuild with @db.sync.method 'recreate' keeps on SQL Server of what you added by hand: triggers, CHECK rules, indexes, change tracking; what it refuses, and what makes it fail."
---

# Rebuild a Table on SQL Server

[`@db.sync.method 'recreate'`](/sync/change-types#recreate) copies the rows into a new table, in one transaction. If anything fails, the old table stays as it was. What you added to the table by hand comes along, as it was:

- **triggers**, with their own text and settings, their first or last place, and disabled ones disabled. They do not fire on the copied rows,
- **`CHECK` rules**, trusted or not, and disabled ones,
- **indexes and unique constraints** of your own: the order of the keys, `INCLUDE`, the filter, `IGNORE_DUP_KEY`, and disabled ones,
- **change tracking**, with its `TRACK_COLUMNS_UPDATED`. Its history starts again, so a reader of the changes must read the table in full once.

<!-- CHECK: change tracking after a rebuild: "a reader of the changes must read the table in full once" (its consumers re-sync from CHANGE_TRACKING_MIN_VALID_VERSION) is not checked live. -->

Your own foreign keys and defaults are brought in line with the model. These are not carried, as on PostgreSQL: rights given with `GRANT`, extended properties, sensitivity classifications, statistics of your own, and the other options of an index, such as the fill factor, compression, a filegroup or partitions. Give them again after the sync.

## Refused before any change {#refused}

The sync of the table stops before it changes anything, with a message that names the reason:

| The table has                                                                                                   | Do this                                                                                |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| a security policy (row-level security)                                                                          | change the columns by hand, or take the table out of the policy, sync, and add it back |
| masked columns (dynamic data masking)                                                                           | remove the masks, sync, and add them back                                              |
| change data capture                                                                                             | disable it for the table, sync, and enable it again                                    |
| a trigger whose text cannot be read: encrypted, CLR, or the login of the sync lacks the right `VIEW DEFINITION` | drop it, sync, and create it again                                                     |
| an index of your own that is no plain one, such as an XML, spatial, columnstore or vector index                 | drop it, sync, and create it again                                                     |
| a full-text index in another catalog than the one of Atscript DB                                                | drop it, sync, and create it again                                                     |

<!-- CHECK: uncommitted work on sync/own-objects.ts also refuses a DENY on the table or one of its columns, a ledger table, and a trigger whose first line (CREATE TRIGGER <name> ON <table>) can't be read. If it lands, add rows: "a DENY on the table or one of its columns | revoke it, sync, and deny it again", "a ledger table | change its columns by hand", and add "or whose first line cannot be read" to the trigger row. -->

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
