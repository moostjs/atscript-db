---
description: "Dates on SQL Server: milliseconds in a BIGINT, times that the server sets in UTC, and groups by day, week or month with the Windows time zones of SQL Server, including the zones whose labels differ."
---

# Dates and Time Zones on SQL Server

In your code a date is always a number, the [milliseconds since 1970](/api/field-types). On SQL Server it is the same number in a `BIGINT` column, with or without a default. So:

- milliseconds are kept, and every year works,
- `@db.default.now` fills in the current time of the server in UTC. The time zone of the server and of the session do not matter, and there is nothing to set up.

## Groups by day, week or month {#calendar-buckets}

[Calendar groups](/api/calendar-buckets) work without any setup. SQL Server names its time zones the way Windows does, such as `W. Europe Standard Time`. You still write the IANA name, `Europe/Berlin`: Atscript DB maps it to the Windows name with the list of the Unicode CLDR. The Java adapter of Atscript uses the same list, so both give the same groups.

```ts
const daily = await orders.aggregate({
  controls: {
    $groupBy: ["day"],
    $select: [
      { $bucket: "day", $field: "createdAt", $tz: "Europe/Berlin", $as: "day" },
      { $fn: "count", $field: "*", $as: "orders" },
    ],
    $sort: { day: 1 },
  },
});
// [{ day: "2026-03-02", orders: 3 }, …]
```

A zone without a Windows name, such as `Antarctica/Troll`, is refused with `BUCKET_TZ_UNAVAILABLE`, a `501` in the REST API:

```text
SQL Server has no time zone for "Antarctica/Troll"
```

So is a zone that your server does not know: `SQL Server does not know the time zone "…"`. The query never falls back to UTC.

<!-- AZURE: Azure SQL's zone list (sys.time_zone_info: 144 zones in the master probe) is checked in the pass. -->

## Where the labels differ from IANA {#zone-differences}

For most zones the labels are the same as with the IANA rules. A Windows zone has its own history of clock changes, though. Checked against the server for 2012 to 2035, these zones differ:

| Zone                                   | Difference                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `America/Havana`                       | keeps summer time from 2026-11-01 to 2027-03-14: the labels of days and weeks are wrong then                               |
| `Europe/Chisinau`, `Africa/Casablanca` | the hour of a clock change differs (in Casablanca around Ramadan): only hour labels                                        |
| `Asia/Almaty`, `Asia/Qostanay`         | an hour off from 2012 to February 2024                                                                                     |
| `America/Chihuahua`, `America/Ojinaga` | an hour off from 2012 to 2022                                                                                              |
| `America/Coyhaique`                    | an hour off from 2017 to 2024                                                                                              |
| `America/Scoresbysund`                 | right since April 2024, except 168 hours around the spring changes of 2012 to 2035. Before April 2024 most hours are wrong |
| `Antarctica/Casey`                     | wrong in its periods at UTC+11 before March 2023                                                                           |
| `Antarctica/Vostok`                    | wrong before 2023-12-18                                                                                                    |

- In the zones that are an hour off, the Windows zone applies its present rules to the years before.
- Older dates can follow the present rules of a zone too.
- For the last three zones the list leaves the CLDR on purpose, because the CLDR still names an outdated Windows zone for them. Atscript DB takes `Greenland Standard Time`, `W. Australia Standard Time` and `West Asia Standard Time`. When the CLDR changes these entries, the list follows it again.

## Next steps

- [Group by Day, Week or Month](/api/calendar-buckets)
- [Calendar Bucket Rules](/api/bucket-reference)
- [SQL Server](./mssql): column types
