---
description: "Dates on MySQL: why the session must be in UTC, how to repair stored times, milliseconds, times set by the server, and zone tables for calendar groups."
---

# Dates and Time Zones on MySQL

In your code a date is always a number, the [milliseconds since 1970](/api/field-types). In a MySQL table it depends on the field:

| Field                                                                          | Column        | Range and precision                                       |
| ------------------------------------------------------------------------------ | ------------- | --------------------------------------------------------- |
| with `@db.default.now`, `number.timestamp.created`, `number.timestamp.updated` | `TIMESTAMP`   | whole seconds, from `1970-01-01 00:00:01` to `2038-01-19` |
| `number.timestamp` without a default                                           | `DOUBLE`      | everything, with milliseconds                             |
| with `@db.mysql.type 'DATETIME(3)'`                                            | `DATETIME(3)` | the years 1000 to 9999, with milliseconds                 |

A time outside of the range is an `INVALID_QUERY`, a `400` in the REST API: `Incorrect datetime value: '2039-01-01 00:00:00' for column 'paidAt'`. The same happens to `$inc` on a `TIMESTAMP` or `DATETIME` column: set the new time instead.

## Milliseconds {#fractional-seconds}

`@db.default.now` stores whole seconds. The milliseconds of a time that you write are cut off:

```atscript
// src/shop.as
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.default.now
    createdAt: number.timestamp

    @db.default.now
    @db.mysql.type 'TIMESTAMP(3)'
    paidAt: number.timestamp

    @db.mysql.type 'DATETIME(3)'
    deliverOn?: number.timestamp
}
```

```ts
const time = 1700000000999;
await orders.insertOne({ createdAt: time, paidAt: time, deliverOn: time });

await orders.findById(1);
// { id: 1, createdAt: 1700000000000, paidAt: 1700000000999, deliverOn: 1700000000999 }
```

So give a field `TIMESTAMP(3)` if you sort by it and several rows can come in one second, or if you compare it with a time in your code. For dates after 2038, such as the end of a contract, use a field without a default, or `DATETIME(3)`.

## Session time zone {#session-time-zone}

Atscript DB writes and reads all times in UTC. The connection to MySQL must use UTC as well. Hosted servers usually do, but a server on your own machine takes the zone of the machine. Then

- **a time that the server sets reads wrong**, by the difference to UTC. This concerns `@db.default.now` and [`@db.mysql.onUpdate`](#on-update),
- a time in the hour that is skipped in spring is refused, for a `TIMESTAMP` column.

For a new database, turn on `utcSession`. It sets the zone of each connection:

```ts
import { createAdapter } from "@atscript/db-mysql";

const db = createAdapter("mysql://user:password@localhost:3306/shop", { utcSession: true });
```

Give the same option to [`asc db sync`](/sync/configuration). Or set the zone of the whole server, `default-time-zone = '+00:00'`.

A `DbSpace` with a [`logger`](/guide/connect#space-options) writes one warning at the first insert or sync if the zone is not UTC.

### A database that has data already {#existing-data}

If the sessions had another zone until now, a change to UTC changes how some of the stored times read:

| Column      | The time came from your app                                                | The time was set by MySQL                                                 |
| ----------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `TIMESTAMP` | reads wrong from now on. Repair: `CONVERT_TZ(col, '+00:00', '<old zone>')` | was wrong, is right from now on                                           |
| `DATETIME`  | stays right                                                                | was wrong and stays so. Repair: `CONVERT_TZ(col, '<old zone>', '+00:00')` |
| `DOUBLE`    | stays right                                                                |                                                                           |

A column can have both kinds of values. MySQL sets `number.timestamp.updated` when a row is inserted, and Atscript DB at every update. So repair only the rows that have been updated.

Make a backup, look at the result with a `SELECT`, and then repair the times:

```sql
SET time_zone = '+00:00';
UPDATE orders
SET paidAt = CONVERT_TZ(paidAt, '+00:00', 'America/New_York')
WHERE CONVERT_TZ(paidAt, '+00:00', 'America/New_York') IS NOT NULL;
```

::: danger Do not leave out the last line
`CONVERT_TZ` returns `NULL` without an error if the server does not know the name of the zone. Without the condition, the statement would delete all times. Most new servers know no names: see [below](#calendar-buckets).
:::

If the table has a column with `@db.mysql.onUpdate`, add `touchedAt = touchedAt` for it to the `SET`. Otherwise MySQL sets it to the current time.

## The time of the last change {#on-update}

[`number.timestamp.updated`](/api/update-stamps) works as on every database: Atscript DB sets it with each update. If other programs change the table with SQL of their own, let MySQL set it as well:

```atscript
@db.mysql.onUpdate 'CURRENT_TIMESTAMP'
updatedAt: number.timestamp.updated
```

For a column with milliseconds you need not write more: with `@db.mysql.type 'TIMESTAMP(3)'` it becomes `CURRENT_TIMESTAMP(3)`.

## Groups by day, week or month {#calendar-buckets}

[Calendar groups](/api/calendar-buckets) in another zone than UTC need the time zone tables of the server, and MySQL 8.0.28 or newer, or MariaDB. The servers install these tables empty. Fill them once, and again when the rules of a zone change:

```bash
mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql -u root -p mysql
# MariaDB
mariadb-tzinfo-to-sql /usr/share/zoneinfo | mariadb -u root -p mysql
```

A hosted server often has its own way, see its documentation. Without the tables the query fails with `BUCKET_TZ_UNAVAILABLE`, a `501`:

```text
MySQL cannot convert to time zone "Europe/Berlin": its time zone tables are not loaded
or lack this zone — load them with mysql_tzinfo_to_sql
```

Some Linux systems have a short form of the zone files, without the clock changes after 2037. With them, dates after that year can fall into the wrong day.

## Next steps

- [Update Time and Change Counter](/api/update-stamps)
- [Group by Day, Week or Month](/api/calendar-buckets)
- [MySQL](./mysql): options and column types
