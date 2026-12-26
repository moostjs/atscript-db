# geo-search (db.geoPoint, @db.index.geo, geoSearch, $geoWithin)

Works on MongoDB (Atlas not needed), PostgreSQL with PostGIS, MySQL, SQL Server and SQLite. The memory adapter stores points but cannot search them.

## Quick start

```atscript
@db.table 'listings'
export interface Listing {
    @meta.id
    id: number
    status: string
    @db.index.geo
    geo: db.geoPoint          // [lng, lat]
}
```

```ts
const listings = db.getTable(Listing);

// nearest first, each row has $distance in meters
const near = await listings.geoSearch([-122.42, 37.77], {
  filter: { status: "ACTIVE" },
  controls: { $maxDistance: 50_000, $limit: 20 },
});

const { data, count } = await listings.geoSearchWithCount([-122.42, 37.77], {
  controls: { $limit: 10 },
}); // count = every match

// a plain condition: any read, count, updateMany, deleteMany; no order, no $distance
const within = await listings.findMany({
  filter: { status: "ACTIVE", geo: { $geoWithin: { center: [-122.42, 37.77], radius: 50_000 } } },
});

// several geo fields: name the indexes (@db.index.geo 'dropoff'), put the index name first
await rides.geoSearch("dropoff", [-122.42, 37.77]);
```

## Rules

| #   | Rule                                                                                                                                                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Coordinates are `[lng, lat]`, longitude first**, everywhere: field values, the search point, `$geoWithin.center`, `$center` in the URL.                                                                                                                                                                                       |
| 2   | A write checks the point: two finite numbers, longitude -180…180, latitude -90…90, else a validation error (400).                                                                                                                                                                                                               |
| 3   | All distances are meters. `$maxDistance` / `$minDistance` are controls of `geoSearch`.                                                                                                                                                                                                                                          |
| 4   | The order is always the distance (ties: primary key on SQL databases, no fixed order on MongoDB); `$sort` and `$rank` → `INVALID_QUERY`. `$select` projects like `findMany`; `$distance` is always on the row. Rows without a point are not found. Without `$limit` all matches come back, on MongoDB at most 1,000.            |
| 5   | `isGeoSearchable()` says what the DATABASE can do, not whether the table has a geo index: `true` on MongoDB, MySQL, SQL Server, SQLite; on PostgreSQL only with PostGIS (sync runs `CREATE EXTENSION IF NOT EXISTS postgis`; without it points are stored as JSONB and geo queries fail); `false` on memory.                    |
| 6   | Errors: `GEO_NOT_SUPPORTED` (memory, PostgreSQL without PostGIS), `GEO_INDEX_MISSING` (no `@db.index.geo`, or unknown index name), `FILTER_TYPE_MISMATCH` (`$geoWithin` on a field that is no `db.geoPoint`).                                                                                                                   |
| 7   | `$geoWithin` is a circle only, `{ center, radius }`, radius > 0; needs no index (then a full scan); composes under `$and` / `$or` / `$not`. It type-checks on any list of numbers and is refused at run time; not inside `$some` / `$none`. No URL form: use `/geo`.                                                            |
| 8   | `@db.index.geo` stands on a top-level `db.geoPoint` field and cannot be combined with `@meta.id`, `@db.index.unique`, `@db.rel.FK`, `@db.json`, `@db.encrypted`. The compiler does not check this: the error comes at sync or first use.                                                                                        |
| 9   | A point cannot be sorted or compared. Besides `$geoWithin` only `$exists` works on every database.                                                                                                                                                                                                                              |
| 10  | Index: MongoDB `2dsphere`, PostgreSQL GiST, MySQL `SPATIAL` only on a **required** field (optional: warning, search still works by a scan), SQL Server a spatial index, also on an optional field, only with a primary key of at most 895 bytes (else a scan + sync warning: pass `$maxDistance` on large tables), SQLite none. |
| 11  | Distances differ by about 0.5 % between databases. Never assert exact values.                                                                                                                                                                                                                                                   |
| 12  | Points stored as JSON (PostgreSQL before PostGIS was there) are converted in place by the next sync, values kept.                                                                                                                                                                                                               |

## HTTP

`GET <base>/geo?$center=lng,lat[&$maxDistance=m][&$minDistance=m][&$index=name]` + filters, `$select`, `$with`, `$limit`, `$skip`, `$actions`. With `$page` / `$size` the answer is a `/pages` envelope, else a list of rows. Missing `$center` or any other control (`$sort` too) → 400. Runs `prepareRequest`, `validateControls(controls, "geo")` and `transformFilter` like `/query`. A point hidden by `hasField` is answered like a missing index ([moost-db.md § Hooks](moost-db.md#hooks-override-on-subclass)).

`/meta`: an indexed point has `geo: true`, `sortable: false` (SQL: `filterable: false` + `filterOps: ["$exists"]`, plus `"$geoWithin"` when the database can search); `geoSearchable` is true when the database can search AND the table has a geo index; `crud.geo` lists the controls.

db-client: `client.geoSearch(point, query?)`, `client.geoPages(point, query?, page, size)`.

Docs: https://db.atscript.dev/search/geo-search
