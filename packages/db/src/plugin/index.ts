import { annotationExample } from "@atscript/core";
import type { TAtscriptPlugin } from "@atscript/core";
import { byReferenceWarnings } from "./by-reference";
import { generateModelManifest, type TDbManifestOptions } from "./manifest";
import { dbAggAnnotations } from "./annotations/agg";
import { dbAliasAnnotations } from "./annotations/alias";
import { dbAmountAnnotations } from "./annotations/amount";
import { dbColumnAnnotations } from "./annotations/column";
import { dbComputeAnnotations } from "./annotations/compute";
import { dbIndexAnnotations } from "./annotations/index-ann";
import { dbRelAnnotations } from "./annotations/rel";
import { dbSearchAnnotations } from "./annotations/search";
import { dbSortAnnotations } from "./annotations/sort";
import { dbTableAnnotations } from "./annotations/table";
import { dbUnitAnnotations } from "./annotations/unit";
import { dbViewAnnotations } from "./annotations/view";
import { unknownPropsErrors } from "./unknown-props";

/** Options for {@link dbPlugin}. */
export interface TDbPluginOptions {
  /**
   * When set, full builds (`asc -f dts`) additionally emit a generated model
   * manifest module at this path (relative to the project root): an inventory
   * of every exported `@db.table` / `@db.view` entity —
   * `dbTables` / `dbViews` / `atscriptModels` / `modelsBySpace` (grouped by
   * `@db.space`). Feed it to `syncSchema(db, atscriptModels)` so newly added
   * models can't be silently forgotten.
   */
  manifest?: string | TDbManifestOptions;
}

export const dbPlugin: (options?: TDbPluginOptions) => TAtscriptPlugin = (options) => ({
  name: "db",

  async buildEnd(output, format, repo) {
    if (!options?.manifest) return;
    const manifestOptions =
      typeof options.manifest === "string" ? { path: options.manifest } : options.manifest;
    await generateModelManifest(manifestOptions, output, format, repo);
  },

  diagnostics: (doc) => [...byReferenceWarnings(doc), ...unknownPropsErrors(doc)],

  config() {
    return {
      annotations: {
        db: {
          patch: dbColumnAnnotations.patch,
          table: dbTableAnnotations.table,
          schema: dbTableAnnotations.schema,
          space: dbTableAnnotations.space,
          index: dbIndexAnnotations.index,
          column: dbColumnAnnotations.column,
          default: dbColumnAnnotations.default,
          onUpdate: dbColumnAnnotations.onUpdate,
          writable: dbColumnAnnotations.writable,
          json: dbColumnAnnotations.json,
          ignore: dbColumnAnnotations.ignore,
          encrypted: dbColumnAnnotations.encrypted,
          writeOnly: dbColumnAnnotations.writeOnly,
          http: dbTableAnnotations.http,
          sync: dbTableAnnotations.sync,
          depth: dbTableAnnotations.depth,
          rel: dbRelAnnotations.rel,
          view: dbViewAnnotations.view,
          alias: dbAliasAnnotations.alias,
          agg: dbAggAnnotations.agg,
          compute: dbComputeAnnotations.compute,
          search: dbSearchAnnotations.search,
          sort: dbSortAnnotations.sort,
          amount: dbAmountAnnotations.amount,
          unit: dbUnitAnnotations.unit,
        },
      },
      primitives: {
        db: {
          extensions: {
            vector: {
              type: { kind: "array", of: "number" },
              documentation: annotationExample(
                "Represents a **vector embedding** (array of numbers) for **similarity search**.\n\n" +
                  "- Equivalent to `number[]` but explicitly marks the field as a vector embedding.\n" +
                  "- Each adapter maps this to its native vector type:\n" +
                  "  - **MongoDB** → BSON array\n" +
                  "  - **MySQL** → `VECTOR(N)` on MySQL 9+ and MariaDB, `JSON` on MySQL 8 (vector search does not run on MySQL or MariaDB)\n" +
                  "  - **PostgreSQL** → pgvector `vector(N)`\n" +
                  "  - **SQLite** → Float32 `BLOB` with the `sqlite-vec` extension, JSON `TEXT` without it",
                '@db.search.vector 1536, "cosine"',
                "embedding: db.vector",
              ),
            },
            geoPoint: {
              type: { kind: "array", of: "number" },
              documentation: annotationExample(
                "Represents a **geographic point** as a `[longitude, latitude]` tuple " +
                  "(GeoJSON coordinate order).\n\n" +
                  "- Equivalent to `number[]` of length 2, but explicitly marks the field as a geo point.\n" +
                  "- **Coordinate order is GeoJSON order: longitude first.**\n" +
                  "- Each adapter maps this to its native storage:\n" +
                  "  - **MongoDB** → GeoJSON `{ type: 'Point', coordinates: [lng, lat] }`\n" +
                  "  - **PostgreSQL** → PostGIS `geography(Point,4326)` (JSONB without PostGIS)\n" +
                  "  - **MySQL** → `POINT SRID 4326`\n" +
                  "  - **SQLite** → JSON `TEXT` (haversine-based search)",
                "@db.index.geo",
                "geo: db.geoPoint",
              ),
            },
            currencyCode: {
              type: "string",
              documentation: annotationExample(
                "Represents a **currency code** — typically ISO 4217 (`'USD'`, `'EUR'`, `'JPY'`) " +
                  "but accepts any uppercase alphanumeric code 2–10 chars long, so crypto and " +
                  "custom codes (`'BTC'`, `'USDC'`, `'POINTS'`) fit too.\n\n" +
                  "Pair with `@db.amount.currency.ref 'fieldName'` on a `decimal` field to bind " +
                  "the amount to its row-level currency. The validator checks that the ref target " +
                  "resolves to this type (or a plain `string`).",
                "currency: db.currencyCode",
                "@db.amount.currency.ref 'currency'",
                "amount: decimal",
              ),
              annotations: {
                "expect.pattern": [
                  {
                    pattern: "^[A-Z0-9]{2,10}$",
                    message: "Invalid currency code (expected 2–10 uppercase letters or digits)",
                  },
                ],
              },
            },
          },
        },
      },
    };
  },
});
