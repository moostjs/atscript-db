import type { TAtscriptAnnotatedType, TAtscriptTypeObject } from "@atscript/typescript/utils";

import type { TDbFieldMeta } from "../types";

const SERIES = "db.mongo.timeseries";
const TIME = "db.mongo.timeseries.time";
const KEY = "db.mongo.timeseries.key";

/** The marked fields of a `@db.mongo.timeseries` table, by logical name (both top-level). */
export interface TDbTimeSeries {
  /** The field that holds the time of a row. */
  time: string;
  /** The field that names the series a row belongs to, when the model marks one. */
  key?: string;
}

/**
 * The time series a table's type declares, or `undefined`: only
 * `@db.mongo.timeseries` on the table itself makes one. The field marks
 * alone (a field declared by reference to a series' time) mean nothing.
 * @throws when the type is marked but has not exactly one time field.
 */
export function timeSeriesOf(type: TAtscriptAnnotatedType): TDbTimeSeries | undefined {
  if (!has(type, SERIES) || type.type.kind !== "object") return undefined;
  const { props } = type.type as TAtscriptTypeObject;
  const marked = (mark: string) =>
    [...props].filter(([, prop]) => has(prop, mark)).map(([name]) => name);
  const times = marked(TIME);
  if (times.length !== 1) {
    throw new Error(
      `A @db.mongo.timeseries table needs exactly one time field (mongo.timeseries.time), found ${times.length}`,
    );
  }
  return { time: times[0]!, key: marked(KEY)[0] };
}

const has = (type: TAtscriptAnnotatedType, annotation: string): boolean =>
  (type.metadata as unknown as ReadonlyMap<string, unknown>).has(annotation);

/**
 * Whether column `fd` holds the time of a `@db.mongo.timeseries` table: its
 * time field, or a view column reading it (or the `min` / `max` over it).
 */
export function holdsSeriesTime(fd: TDbFieldMeta | undefined): boolean {
  return (fd?.viewSourceField ?? fd)?.timeSeriesTime === true;
}

/** The refusal of a `sum` / `avg` of a series' time — a MongoDB date has neither. */
export function seriesTimeSumMessage(fn: string, field: string): string {
  return `${fn}("${field}") — the time of a @db.mongo.timeseries table has no sum or average; use min, max, first, last or a calendar bucket`;
}
