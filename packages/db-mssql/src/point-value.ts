import type { TValueFormatterPair } from "@atscript/db";
import { normalizeGeoPointValue } from "@atscript/db-sql-tools";

/**
 * A `db.geoPoint` ↔ a GEOGRAPHY column: written as WKT text
 * `POINT(<lng> <lat>)`, which SQL Server converts to a GEOGRAPHY point of
 * SRID 4326; read from the driver's parsed geography (`{ points: [{ lng, lat }] }`)
 * back to `[lng, lat]`. Any other value (a `$geoWithin` circle) passes through.
 */
export const geoPointFormatter: TValueFormatterPair = {
  toStorage(value) {
    const point = normalizeGeoPointValue(value);
    return point ? `POINT(${point[0]} ${point[1]})` : value;
  },
  fromStorage(value) {
    const first = (value as { points?: Array<{ lng?: unknown; lat?: unknown }> } | null)
      ?.points?.[0];
    return typeof first?.lng === "number" && typeof first.lat === "number"
      ? [first.lng, first.lat]
      : value;
  },
};
