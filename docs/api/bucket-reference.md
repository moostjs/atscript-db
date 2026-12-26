---
description: "Exact rules of calendar buckets: clock changes, time zones, allowed fields, errors and databases."
---

# Calendar Bucket Rules

This page has the exact rules for [grouping by day, week or month](/api/calendar-buckets): clock changes, time zones, allowed fields, errors and databases. A _calendar bucket_ is one such period in `$select`.

## The value

| Unit                                      | Value                                         | Example            |
| ----------------------------------------- | --------------------------------------------- | ------------------ |
| `day`, `week`, `month`, `quarter`, `year` | `YYYY-MM-DD`: the local date of the first day | `2026-03-30`       |
| `hour`                                    | `YYYY-MM-DDTHH:00`: the local date and hour   | `2026-03-30T14:00` |

- Quarters start in January, April, July and October.
- The value is `null` for a row without a timestamp, and for a moment before `1970-01-02T00:00:00Z` or from `3000-01-01T00:00:00Z` on.
- Its type is `string`, or `string | null` when the field is optional.
- `$having` compares it as text: `{ hour: { $gte: "2026-10-25T00:00" } }`.

## Hours and clock changes {#clock-changes}

An hour is the hour on the clock in the time zone. In Berlin, summer time ends on 25 October 2026 and begins on 29 March 2026:

| Moment (UTC)        | Hour in `Europe/Berlin`  |
| ------------------- | ------------------------ |
| `2026-10-24T23:30Z` | `2026-10-25T01:00`       |
| `2026-10-25T00:30Z` | `2026-10-25T02:00`       |
| `2026-10-25T01:30Z` | `2026-10-25T02:00` again |
| `2026-03-29T00:30Z` | `2026-03-29T01:00`       |
| `2026-03-29T01:30Z` | `2026-03-29T03:00`       |

- **The hour that comes twice is one group** with the rows of two hours. In the same way that day has 25 hours.
- **The hour that is skipped does not exist.** Pass `tz` to `bucketSeries()`, and it leaves this hour out too.
- In zones with half hours or quarters of an hour, such as `Asia/Kolkata`, an hour starts at :30 or :15 of an hour in UTC.
- If all intervals must have the same length, group in `UTC` and convert the times for display.

`bucketStartInstant()` gives the first of the two moments for an hour that comes twice. For a skipped hour, or a day whose midnight is skipped, it gives the first moment after the change.

## Time zones

| `$tz`                            | Result                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `Europe/Berlin`, `europe/berlin` | accepted                                                                         |
| `UTC`, `Etc/GMT+3`               | accepted                                                                         |
| `Asia/Calcutta`, `US/Eastern`    | accepted: another name of `Asia/Kolkata`, `America/New_York`                     |
| `+02:00`                         | refused: `Invalid time zone "+02:00" — use an IANA name such as "Europe/Berlin"` |
| `CEST`                           | refused: `Unknown time zone "CEST"`                                              |

Allowed names are those that Node.js knows. So you can send the zone of the browser as it is, `Intl.DateTimeFormat().resolvedOptions().timeZone`: some browsers still give an old name such as `Asia/Calcutta`.

## Fields {#fields}

The field must be a `number.timestamp`, `number.timestamp.created` or `number.timestamp.updated`. You need no annotation for it. These are refused:

| Field                                                  | Reason in the message                                 |
| ------------------------------------------------------ | ----------------------------------------------------- |
| any other type                                         | `not a timestamp field (declare it number.timestamp)` |
| inside a list or a `@db.json` value, on every database | `inside JSON-stored column "…"`                       |
| no dimension, on a table with [marks](/api/dimensions) | `not a dimension`                                     |
| [encrypted](/api/encryption)                           | the code is `ENC_FIELD_AGG`                           |
| [`@db.writeOnly`](/http/write-only), over HTTP         | `Field "…" is @db.writeOnly and cannot be aggregated` |

In code the message starts with `Cannot bucket "total" — …`, over HTTP with `Bucketing field "total" is not permitted — …`. `errors[0].path` is the field.

## The name

- Without `$as` it is unit and field: `week_createdAt`.
- A field of a nested object, such as `stats.firstSeenAt`, needs an `$as`.
- It has only letters, digits and `_`, does not start with a digit, is used once, and is no name of a field in the table.

## Errors {#errors}

| Situation                                                                               | Code                    | Status |
| --------------------------------------------------------------------------------------- | ----------------------- | ------ |
| unknown unit, first day of the week or zone; `$weekStart` with another unit than `week` | `INVALID_QUERY`         | 400    |
| not in `$groupBy`, a wrong name, or not in a grouped query                              | `INVALID_QUERY`         | 400    |
| a field that is not allowed                                                             | `INVALID_QUERY`         | 400    |
| an encrypted field                                                                      | `ENC_FIELD_AGG`         | 400    |
| the adapter has no calendar buckets, or not this unit                                   | `BUCKET_NOT_SUPPORTED`  | 400    |
| the database does not know the zone                                                     | `BUCKET_TZ_UNAVAILABLE` | 501    |

The last one is a problem of the server and not of the request: usually the time zone tables of MySQL are empty, or SQL Server has no Windows name for the zone, as for `Antarctica/Troll`. No database falls back to UTC without an error.

## Databases

All six units work on every database that comes with Atscript DB.

| Database                    | Needs                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| SQLite                      | a driver with `registerFunction`. The driver that `createAdapter()` uses has it; see [other drivers](/adapters/sqlite-drivers) |
| MySQL                       | [time zone tables](/adapters/mysql-time) for every zone but UTC; version 8.0.28 or later (64 bit), or MariaDB                  |
| SQL Server                  | nothing. A zone without a Windows name, such as `Antarctica/Troll`, is [refused](/adapters/mssql-time#calendar-buckets)        |
| PostgreSQL, MongoDB, memory | nothing                                                                                                                        |

Each database has its own list of clock changes; SQLite and the memory adapter use the one of Node.js. SQL Server uses the time zones of Windows: for a few zones its labels [differ from IANA](/adapters/mssql-time#zone-differences). When a country changes its rules and only one of them is updated, rows near midnight can fall on different days. Keep the time zone data up to date.

## In a user interface {#discovering-support-through-meta}

[`/meta`](/http/meta) tells what a client can offer: `bucketUnits` lists the units of the database, and `fields["createdAt"].bucketable` is `true` for every field that the server accepts.

If you write your own check, `bucketSourceVerdict()` applies the rules for fields: see [Aggregates of an adapter](/adapters/creating/aggregates#calendar-buckets).
