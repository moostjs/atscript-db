/**
 * Vector search on SQL Server (rule 17): a `@db.search.vector` field is a
 * `VECTOR(n)` column on a server with the type (SQL Server 2025, Azure SQL)
 * and is searched by an exact scan, `VECTOR_DISTANCE` over every row; on
 * SQL Server 2022 it stays JSON text and the table is not vector-searchable.
 * Pure.
 */
import { DbError } from "@atscript/db";
import type { TDbFieldMeta } from "@atscript/db";
import type { TSqlFragment, TVectorMetric } from "@atscript/db-sql-tools";

import { MAX_TEXT_TYPE } from "./type-mapper";
import type { TMssqlServerInfo } from "./types";

/** A `@db.search.vector` field of a table. */
export interface TVectorField {
  path: string;
  /** Physical. */
  column: string;
  dimensions: number;
  similarity: TVectorMetric;
  /** `@db.search.vector`'s index name, else the path. */
  indexName: string;
  /** `@db.search.vector.threshold`: the default lowest `$score`. */
  threshold?: number;
}

/** `@db.search.vector` of a field: its dimensions, similarity and index name. */
type TVectorMeta = { dimensions: number; similarity?: string; indexName?: string };

/** The `@db.search.vector` of `field`, if any. */
function vectorMeta(field: TDbFieldMeta): TVectorMeta | undefined {
  return field.type?.metadata?.get("db.search.vector") as TVectorMeta | undefined;
}

/** The dimensions of a `@db.search.vector` field, else `undefined`. */
export function vectorDimensions(field: TDbFieldMeta): number | undefined {
  return vectorMeta(field)?.dimensions;
}

/**
 * A `@db.search.vector` field. It has no empty value: SQL Server has no
 * empty vector (`'[]'` is refused, 13670) and allows no default on a
 * `VECTOR` column (1752), and on 2022 `[]` would be a vector of other
 * dimensions. So schema sync never fills one in: a required vector column
 * is added without a default, kept without a fallback in a recreate, and
 * made NOT NULL without a backfill.
 */
export function isVectorField(field: TDbFieldMeta): boolean {
  return vectorMeta(field) !== undefined;
}

/** The table's vector fields, in field order (the first is the default index). */
export function vectorFields(fields: readonly TDbFieldMeta[]): TVectorField[] {
  return fields.flatMap((field): TVectorField[] => {
    const meta = vectorMeta(field);
    if (!meta || field.ignored) return [];
    const threshold = field.type?.metadata?.get("db.search.vector.threshold") as number | undefined;
    return [
      {
        path: field.path,
        column: field.physicalName,
        dimensions: meta.dimensions,
        similarity: (meta.similarity ?? "cosine") as TVectorMetric,
        indexName: meta.indexName || field.path,
        threshold,
      },
    ];
  });
}

/**
 * The column type of a vector of `dimensions`: `VECTOR(n)` on a server with
 * the type, else `NVARCHAR(MAX)` (JSON text, also while the server is not
 * known yet). After an upgrade, schema sync's `ALTER COLUMN` converts the
 * text column in place.
 */
export function vectorColumnType(
  dimensions: number,
  info: Pick<TMssqlServerInfo, "vectorType"> | undefined,
): string {
  return info?.vectorType ? `VECTOR(${dimensions})` : MAX_TEXT_TYPE;
}

/**
 * `VECTOR_DISTANCE`'s function of each similarity: `cosine` 1 − cos,
 * `euclidean` the straight-line distance, `dot` the negative dot product
 * (pgvector's `<#>`) — each the distance scale of its shared `$score`
 * metric.
 */
const VECTOR_FN: Record<TVectorMetric, "cosine" | "euclidean" | "dot"> = {
  cosine: "cosine",
  euclidean: "euclidean",
  dotProduct: "dot",
};

/**
 * `VECTOR_DISTANCE('<fn>', <col>, CAST(? AS VECTOR(n)))` from `vector` (bound
 * as JSON text: a bare text parameter is refused, 8116); NULL for a row
 * without a vector.
 */
export function vectorDistanceSql(
  quotedCol: string,
  field: TVectorField,
  vector: readonly number[],
): TSqlFragment {
  return {
    sql: `VECTOR_DISTANCE('${VECTOR_FN[field.similarity]}', ${quotedCol}, CAST(? AS VECTOR(${field.dimensions})))`,
    params: [JSON.stringify(vector)],
  };
}

/** The search-index entry of `field` (`getSearchIndexes`). */
export function describeVector(field: TVectorField): string {
  return `VECTOR(${field.dimensions}) on ${field.path}, ${field.similarity}, exact scan`;
}

/** `NOT_SUPPORTED` at `$vector`: the server has no `vector` type (rule 17). */
export function vectorNotSupported(): DbError {
  return new DbError("NOT_SUPPORTED", [
    { path: "$vector", message: "Vector search needs SQL Server 2025 or Azure SQL" },
  ]);
}
