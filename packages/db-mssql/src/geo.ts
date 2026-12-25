/**
 * Geo on SQL Server (rule 6): `db.geoPoint` is a `GEOGRAPHY` point of SRID
 * 4326 (written as WKT, `point-value.ts`); distances are `STDistance`, in
 * meters on the WGS 84 ellipsoid, as PostGIS measures them. `@db.index.geo`
 * is a spatial index, which SQL Server builds only on a table with a
 * clustered primary key. Pure.
 */
import type { TDbIndex } from "@atscript/db";
import type { TGeoCircle, TSqlFragment } from "@atscript/db-sql-tools";

import { qi } from "./quote";

/**
 * `<col>.STDistance(geography::Point(?, ?, 4326))`: meters from `point`
 * (`[lng, lat]`; `Point` takes the latitude first), NULL for a row without
 * a point.
 */
export function geoDistanceSql(quotedCol: string, point: readonly [number, number]): TSqlFragment {
  return {
    sql: `${quotedCol}.STDistance(geography::Point(?, ?, 4326))`,
    params: [point[1], point[0]],
  };
}

/** `$geoWithin` (`SqlDialect.geoWithin`): the rows within `radius` meters of `center`. */
export function mssqlGeoWithin(quotedCol: string, circle: TGeoCircle): TSqlFragment {
  const distance = geoDistanceSql(quotedCol, circle.center);
  return { sql: `${distance.sql} <= ?`, params: [...distance.params, circle.radius] };
}

/**
 * `CREATE SPATIAL INDEX "name" ON t ("col") USING GEOGRAPHY_AUTO_GRID`
 * (transactional; error 12008 on a table without a clustered primary key).
 */
export function spatialIndexSql(quotedTable: string, index: TDbIndex, name: string): string {
  return `CREATE SPATIAL INDEX ${qi(name)} ON ${quotedTable} (${qi(index.fields[0]!.name)}) USING GEOGRAPHY_AUTO_GRID`;
}

/** Why a geo index on a table without a primary key is not created (index sync warns it). */
export function keylessGeoIndexWarning(index: TDbIndex, table: string): string {
  return `[atscript/db-mssql] geo index "${index.name}" on "${table}": SQL Server builds a spatial index only on a table with a clustered primary key — geo search scans the table`;
}
