/**
 * Geo on SQL Server (rule 6): `db.geoPoint` is a `GEOGRAPHY` point of SRID
 * 4326 (written as WKT, `point-value.ts`); distances are `STDistance`, in
 * meters on the WGS 84 ellipsoid, as PostGIS measures them. `@db.index.geo`
 * is a spatial index, which SQL Server builds only on a table with a
 * clustered primary key of at most 895 bytes. Pure.
 */
import type { AtscriptDbReadable, TDbFieldMeta, TDbIndex } from "@atscript/db";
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
 * (transactional; error 12008 on a table without a clustered primary key,
 * 12016 on one whose key is over 895 bytes).
 */
export function spatialIndexSql(quotedTable: string, index: TDbIndex, name: string): string {
  return `CREATE SPATIAL INDEX ${qi(name)} ON ${quotedTable} (${qi(index.fields[0]!.name)}) USING GEOGRAPHY_AUTO_GRID`;
}

/** The most bytes the primary key of a table with a spatial index may declare (12016). */
const SPATIAL_KEY_MAX_BYTES = 895;

/** The bytes of the fixed-size types `typeMapper` gives (`keyColumnBytes`). */
const FIXED_BYTES: Readonly<Record<string, number>> = {
  BIT: 1,
  TINYINT: 1,
  SMALLINT: 2,
  INT: 4,
  REAL: 4,
  BIGINT: 8,
  FLOAT: 8,
};

/**
 * The most bytes a key column of `sqlType` (as `typeMapper` spells it) holds,
 * as SQL Server counts them for a spatial index (by the declared type): text
 * and binary by their length (2 per character of `NCHAR` / `NVARCHAR`), a
 * `DECIMAL` / `NUMERIC` by its precision, the integer, `BIT` and float types
 * by their size; 0 for another type (a `@db.mssql.type` override: the
 * server's own check decides).
 */
export function keyColumnBytes(sqlType: string): number {
  const text = /^(N?)(?:VAR)?CHAR\((\d+)\)$/.exec(sqlType);
  if (text) return Number(text[2]) * (text[1] ? 2 : 1);
  const binary = /^(?:VAR)?BINARY\((\d+)\)$/.exec(sqlType);
  if (binary) return Number(binary[1]);
  const decimal = /^(?:DECIMAL|NUMERIC)\((\d+),\d+\)$/.exec(sqlType);
  if (decimal) {
    const p = Number(decimal[1]);
    return p <= 9 ? 5 : p <= 19 ? 9 : p <= 28 ? 13 : 17;
  }
  return FIXED_BYTES[sqlType] ?? 0;
}

/**
 * Whether the geo index `index` of `table` is built (index sync's
 * `skipIndex` verdict; a restore after a lift asks too), the columns typed
 * by the adapter's `typeMapper`:
 * - `undefined`: built, a spatial index over a `GEOGRAPHY` column of a
 *   table with a primary key of at most 895 bytes (the adapter's keys are
 *   clustered);
 * - a warning: skipped, geo search scans the table — the table has no
 *   primary key (12008), or one over 895 bytes by its declared types
 *   (12016, also on an empty table);
 * - `null`: skipped silently — the column is no `GEOGRAPHY` (an encrypted
 *   field, a `@db.mssql.type` override, a `number[]` field).
 */
export function geoIndexVerdict(
  index: TDbIndex,
  table: Pick<AtscriptDbReadable, "tableName" | "fieldDescriptors">,
  typeMapper: (field: TDbFieldMeta) => string,
): string | null | undefined {
  const column = index.fields[0]?.name;
  const field = table.fieldDescriptors.find((f) => f.physicalName === column);
  if (!field || typeMapper(field) !== "GEOGRAPHY") return null;
  const key = table.fieldDescriptors.filter((f) => f.isPrimaryKey);
  const head = `[atscript/db-mssql] geo index "${index.name}" on "${table.tableName}": SQL Server builds a spatial index only on a table with a clustered primary key`;
  if (key.length === 0) return `${head} — geo search scans the table`;
  const bytes = key.reduce((sum, f) => sum + keyColumnBytes(typeMapper(f)), 0);
  if (bytes > SPATIAL_KEY_MAX_BYTES) {
    return `${head} of at most ${SPATIAL_KEY_MAX_BYTES} bytes, and this one's columns take up to ${bytes.toLocaleString("en-US")} — geo search scans the table`;
  }
  return undefined;
}
