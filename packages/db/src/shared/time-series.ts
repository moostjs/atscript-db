import type { TAtscriptAnnotatedType, TAtscriptTypeObject } from "@atscript/typescript/utils";

import { DbError } from "../db-error";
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

/** Why an insert-only table refuses a write. */
export const INSERT_ONLY_REASON = {
  update: "its rows are not updated or replaced",
  ignore: "an insert cannot ignore conflicts, as the rows have no unique key",
  readBack: "an inserted row cannot be read back, as it has no key",
  deleteOne: "a row has no id to be deleted by",
  nested: "its rows and related rows are written on their own, not in one nested write",
  transaction: "it cannot be written inside a transaction",
} as const;

/** What to call instead — in the error's own message only: over HTTP there is no such call. */
const WAY_OUT: { [reason in keyof typeof INSERT_ONLY_REASON]?: string } = {
  update: "delete them by filter and insert them again",
  deleteOne: "use deleteMany(filter)",
};

/** The `INSERT_ONLY` error of a write a `@db.mongo.timeseries` table refuses. */
export function insertOnlyError(
  tableName: string,
  reason: keyof typeof INSERT_ONLY_REASON,
  path = "",
): DbError {
  const message = `Table "${tableName}" is insert-only (@db.mongo.timeseries): ${INSERT_ONLY_REASON[reason]}`;
  const wayOut = WAY_OUT[reason];
  return new DbError("INSERT_ONLY", [{ path, message }], wayOut && `${message} — ${wayOut}`);
}
