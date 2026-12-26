---
description: "Find rows near a point on the map: store coordinates, sort by distance, filter by a circle, and search over HTTP."
---

# Geo Search

A geo search finds what is nearby: shops, stops, customers. Store the place as a `db.geoPoint`, and give it an index:

```atscript
// src/store.as
@db.table 'stores'
export interface Store {
    @meta.id
    id: number

    name: string

    open: boolean

    @db.index.geo
    location: db.geoPoint
}
```

::: warning Longitude first
A point is `[longitude, latitude]`, for Berlin `[13.405, 52.52]`. Most maps show the two the other way round.
:::

## Sort by distance

```ts
await stores.insertMany([
  { id: 1, name: "Berlin", open: true, location: [13.405, 52.52] },
  { id: 2, name: "Potsdam", open: true, location: [13.0645, 52.3906] },
  { id: 3, name: "Paris", open: false, location: [2.3522, 48.8566] },
]);

const near = await stores.geoSearch([13.4, 52.5], {
  filter: { open: true },
  controls: { $maxDistance: 50_000, $select: ["name"], $limit: 20 },
});
// [
//   { name: "Berlin", $distance: 2249.4943816790446 },
//   { name: "Potsdam", $distance: 25788.0645698319 },
// ]
```

The nearest row comes first. `$distance` is in **meters**, in a straight line. It is always there, whatever you select. Databases use slightly different sizes of the earth, so the last digits differ, also between MySQL and MariaDB.

| Control                        | Meaning                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `$maxDistance`, `$minDistance` | only rows up to, or from, this distance in meters                                                                  |
| `$limit`, `$skip`              | part of the rows. Without `$limit` you get all, on MongoDB [at most 1,000](/adapters/mongodb-queries#search-limit) |
| `$select`, `$with`             | [fields](/api/select) and [related rows](/relations/loading)                                                       |

`$sort` is refused: the order is the distance. `geoSearchWithCount()` answers `{ data, count }` with the number of all matches.

## Filter by a circle {#geo-within}

`$geoWithin` is a condition for a normal filter. Use it when the distance itself does not matter, also in `count`, `updateMany` and `deleteMany`:

```ts
await stores.findMany({
  filter: { location: { $geoWithin: { center: [13.4, 52.5], radius: 50_000 } } },
  controls: { $sort: { name: 1 } },
});
// Berlin, Potsdam
```

Both parts are required, and the radius must be above 0. It is a circle, there are no other shapes. The field needs no index for it, but without one the database reads every row. In a URL you cannot write it: use `/geo`.

## Several places {#several-points}

Give each index a name, and put the name first:

```atscript
// src/delivery.as
@db.table 'deliveries'
export interface Delivery {
    @meta.id
    id: number

    @db.index.geo 'from'
    pickup: db.geoPoint

    @db.index.geo 'to'
    dropoff?: db.geoPoint
}
```

```ts
await deliveries.geoSearch("to", [13.4, 52.5]);
```

Without a name in the call, the first index is used. A row without a point is not found.

## Over HTTP {#http-access-get-geo}

The [REST API](/http/) has a request of its own, `GET /geo`:

```bash
curl "http://localhost:3000/stores/geo?\$center=13.4,52.5&\$maxDistance=50000&open=true&\$select=name"
```

```json
[
  { "name": "Berlin", "id": 1, "$distance": 2249.4943816790446 },
  { "name": "Potsdam", "id": 2, "$distance": 25788.0645698319 }
]
```

| Parameter                                                  | Meaning                                                                             |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `$center`                                                  | required: `longitude,latitude`                                                      |
| `$maxDistance`, `$minDistance`                             | in meters                                                                           |
| `$index`                                                   | the name of the index                                                               |
| filters, `$select`, `$with`, `$limit`, `$skip`, `$actions` | as in [`/query`](/http/query-syntax)                                                |
| `$page`, `$size`                                           | with one of them the answer is a page, `{ data, page, itemsPerPage, pages, count }` |

Every other control is a `400`. If the user may not see the field of the index, the answer is the same as without an index. In the browser, the [client](/http/client) has `geoSearch()` and `geoPages()`.

## On each database

| Database   | Index                                                                                                             | Needs                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| PostgreSQL | GiST                                                                                                              | the extension PostGIS. Sync installs it if it may. Without it, points are stored, but not searched |
| MySQL      | `SPATIAL`, only if the field is **required**                                                                      | nothing                                                                                            |
| SQL Server | spatial index, also on an optional field, if the [primary key is short enough](/adapters/mssql-search#geo-search) | nothing                                                                                            |
| MongoDB    | `2dsphere`                                                                                                        | nothing, it need not be Atlas                                                                      |
| SQLite     | none: every search reads all rows                                                                                 | nothing                                                                                            |
| memory     |                                                                                                                   | not possible                                                                                       |

Each database measures a little differently: Berlin to Paris is about 876 km on SQLite and 878 km on PostgreSQL. SQL Server measures as PostgreSQL does, on the WGS 84 ellipsoid. Do not test for exact values, allow 0.5 %.

## Rules and errors

- A write checks the point: two numbers, longitude from -180 to 180, latitude from -90 to 90. Swapped values are often noticed here: `Latitude 131.4 out of range [-90, 90] (geo points are [lng, lat])`.
- `@db.index.geo` stands on a field at the top of the table. It cannot be combined with `@meta.id`, `@db.index.unique`, `@db.rel.FK`, `@db.json` or `@db.encrypted`. The compiler does not check this: you see the error at sync or at the first use.
- A point cannot be sorted or compared. Besides `$geoWithin`, only `$exists` works on every database.

| Code                   | When                                                             |
| ---------------------- | ---------------------------------------------------------------- |
| `GEO_NOT_SUPPORTED`    | the database cannot do it: memory, or PostgreSQL without PostGIS |
| `GEO_INDEX_MISSING`    | the table has no geo index, or none with this name               |
| `FILTER_TYPE_MISMATCH` | `$geoWithin` on a field that is no `db.geoPoint`                 |
| `INVALID_QUERY`        | a wrong point, a negative distance, `$sort`                      |

`stores.isGeoSearchable()` says whether the **database** can search places. It does not say whether the table has an index.

## Next steps

- [Filter Rows](/api/filters)
- [PostgreSQL](/adapters/postgresql-search#geo-search): install PostGIS
- [SQL Server](/adapters/mssql-search#geo-search): the spatial index, and `$maxDistance` on large tables
